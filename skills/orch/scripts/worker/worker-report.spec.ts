// worker-report.ts 를 가짜 Orca 와 GitHub 포트의 메모리 모델로 본다. 보고 종류와 메일 전달 확인을 다룬다.
// 프로세스를 띄우지 않는다. main 을 tests/helpers/in-process.ts 의 inProcess 안에서 withGitHub(메모리 모델) 로 부른다.
// PR 사실은 PR_FACTS(JSON), PR 조회 실패는 VIEW_FAILS 로 꾸민다. git 은 modules/testkit/git-memory.ts 의 MemoryGit 이 답한다.
// 계획 폴더 검사(plan 스킬의 plan_folders.ts)는 외부 명령으로 보고 planAnswers 에 워크트리마다 답을 정한다.
// 검사 자체의 판단(기준 브랜치에 없는 폴더 찾기)은 skills/plan 의 plan_folders 테스트가 본다. 여기서는 어느 워크트리에서 부르는지와 답을 읽는 쪽을 본다.

import { withReviewSource } from "../lib/pr/fallback-review.ts"
import { evidence, skippedRetry, trust } from "../../tests/fixtures/fallback-review.ts"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, test } from "node:test"
import { MemoryGit } from "../../../../modules/testkit/git-memory.ts"
import { main as orch } from "../../bin/orch.ts"
import { portCallLine } from "../../tests/fixtures/github-memory.ts"
import { readOrcaArgs } from "../../tests/fixtures/orca-args.ts"
import { memoryOf } from "../../tests/fixtures/github-spec.ts"
import { assign, fail, pass, putRecord, recordEvents, request } from "../../tests/fixtures/verification-events.ts"
import { verificationState } from "../core/verification.ts"
import { throughEntry } from "../../tests/helpers/entry-start.ts"
import { inProcess } from "../../tests/helpers/in-process.ts"
import { withGitHub } from "../lib/github/port.ts"
import { shSplit } from "../lib/py.ts"
import type { RunOptions, RunResult, Runner } from "../lib/proc.ts"
import { main } from "./worker-report.ts"

const SHA = "b".repeat(40)
const ORCA = "orca-fake"
const PLAN_FOLDERS = join(import.meta.dirname, "..", "..", "..", "plan", "scripts", "plan_folders.ts")
const SENT = '{"ok":true,"result":{"message":{"id":"msg_r"}}}'
const PASSIVE =
  '{"ok":true,"result":{"recordedOnTask":"task_1","dispatchId":"ctx_1","next":"Recorded as passive progress note on task task_1; NOT delivered as mail and did not wake your coordinator."}}'
const LEFT: RunResult = { code: 1, stdout: "docs/features/demo/tasks/feat-x: 계획 폴더는 PR 에 넣지 않는다\n", stderr: "", timedOut: false }
const CLEAN: RunResult = { code: 0, stdout: "계획 폴더 없음\n", stderr: "", timedOut: false }
// 답을 정하지 않은 워크트리는 origin 이 없는 저장소처럼 검사가 돌지 못한다(종료 코드 2)
const NO_ORIGIN: RunResult = { code: 2, stdout: "", stderr: "plan_folders: origin/main 를 받지 못했다\n", timedOut: false }

let tmp: string
let git: MemoryGit
// 가짜 orca 가 받은 인자 줄. send 는 인자를 한 줄로 기록한다(여러 줄 인자는 줄이 나뉜다)
let orcaLog: string[]
// 가짜 orca 가 받은 인자 배열. 여러 줄 본문을 원문 그대로 비교한다
let orcaArgv: string[][]
// plan_folders.ts 를 부른 인자(--base, --repo)
let planCalls: string[][]
let planAnswers: Map<string, RunResult>
// 조회 명령(check, worker-list)마다 정한 답
let orcaAnswers: Map<string, RunResult>
// 떠 있는 프로세스 목록(ps). 정하지 않으면 ps 를 부르지 않아야 한다
let processList: string | undefined
beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "worker-report-")))
  git = new MemoryGit()
  orcaLog = []
  orcaArgv = []
  planCalls = []
  planAnswers = new Map()
  orcaAnswers = new Map()
  processList = undefined
})
afterEach(() => rmSync(tmp, { recursive: true, force: true }))

function runner(out: string, rc: number, sendStderr: string) {
  return (argv: string[], opts: RunOptions, refuse: Runner): RunResult => {
    if (argv[0] === ORCA) {
      orcaArgv.push(argv.slice(1))
      orcaLog.push(
        ...argv
          .slice(1)
          .map((a) => `[${a}]`)
          .join("")
          .split("\n"),
      )
      // readOrcaArgs 는 보내는 명령의 옵션만 안다. 조회의 답은 먼저 낸다
      const answer = orcaAnswers.get(argv[2])
      if (answer) return answer
      const { refusal } = readOrcaArgs(argv.slice(1))
      if (refusal) return { code: 1, stdout: `${refusal}\n`, stderr: "", timedOut: false }
      return { code: rc, stdout: `${out}\n`, stderr: `${sendStderr}\n`, timedOut: false }
    }
    if (argv[0] === "git") return git.run(argv.slice(1), { cwd: opts.cwd })
    if (argv[0] === "ps" && processList !== undefined) return { code: 0, stdout: processList, stderr: "", timedOut: false }
    const at = argv.indexOf(PLAN_FOLDERS)
    if (argv[0] === process.execPath && at >= 0) {
      const args = argv.slice(at + 1)
      planCalls.push(args)
      return planAnswers.get(args[args.indexOf("--repo") + 1]) ?? NO_ORIGIN
    }
    return refuse(argv, opts)
  }
}

// PR_FACTS 는 --ready 로 준 PR 의 사실(JSON), VIEW_FAILS 는 PR 조회를 실패로 끝낼 종료 코드다. 둘은 환경이 아니라 메모리 모델로 간다
async function invoke(args: string[], out = SENT, rc = 0, cwd?: string, given: NodeJS.ProcessEnv = {}) {
  const { PR_FACTS: facts, VIEW_FAILS: fails, FAKE_SEND_STDERR: sendStderr, ...extra } = given
  const pr = args.includes("--ready") ? args[args.indexOf("--ready") + 1] : undefined
  const failure = { kind: "exit", code: Number(fails), stderr: "gh failed\n" } as const
  const memory = memoryOf({
    state: { requiredChecks: { main: JSON.parse(given.BASE_CHECKS ?? "[]") }, prs: facts && pr ? { [pr]: JSON.parse(facts) } : {} },
    failures: fails ? { "pulls.viewJson": [failure, failure, failure] } : given.RULES_FAIL ? { "repos.requiredChecks": [{ ...failure, code: 1 }] } : {},
  } as Parameters<typeof memoryOf>[0])
  const env: Record<string, string | undefined> = {
    ORCA,
    ORCH_OUTPUT: "short",
    ORCH_GH_CACHE: "0",
    ORCH_DIR: tmp,
    GIT_DIR: undefined,
    GIT_WORK_TREE: undefined,
    // 빠진 --from 을 이 값으로 채운다. 테스트를 띄운 터미널의 값이 섞이지 않게 extra 로 줄 때만 둔다
    ORCA_TERMINAL_HANDLE: undefined,
    ...extra,
  }
  const done = await inProcess(() => withGitHub(memory, () => main(args)), { env, cwd: cwd ?? tmp, runner: runner(out, rc, sendStderr ?? "") })
  // 포트를 거치지 않은 gh 호출이나 모르는 명령은 없어야 한다
  assert.deepEqual(done.spawned, [])
  const log = orcaLog.length ? `${orcaLog.join("\n")}\n` : ""
  const ghLog = memory.calls.map((call) => `${portCallLine(call)}\n`).join("")
  return { status: done.code, stdout: done.stdout, stderr: done.stderr, log, ghLog, calls: memory.calls }
}

const IDS = ["--from", "term_w", "--task-id", "task_1", "--dispatch-id", "ctx_1"]

// 준비됨에는 독립 검증 선택이 꼭 있어야 한다. 선택을 보지 않는 테스트는 not-needed 와 열린 feat/x PR 로 채운다
async function report(args: string[], out = SENT, rc = 0, cwd?: string, extra: NodeJS.ProcessEnv = {}) {
  const ready = args.includes("--ready")
  const chosen = ready && !args.includes("--verification") ? [...args, "--verification", "not-needed"] : args
  const facts = JSON.stringify({ headRefName: "feat/x", state: "OPEN", ...JSON.parse(extra.PR_FACTS ?? "{}") })
  return await invoke([...IDS, ...chosen], out, rc, cwd, ready ? { ...extra, PR_FACTS: facts } : extra)
}

function gitIn(dir: string, gitArgs: string[]): string {
  const done = git.run(gitArgs, { cwd: dir })
  assert.equal(done.code, 0, `${gitArgs.join(" ")}: ${done.stderr}`)
  return done.stdout.trim()
}

function commitRepo(): { dir: string; sha: string } {
  const dir = join(tmp, "repo")
  mkdirSync(dir)
  gitIn(dir, ["init", "-q", "-b", "main"])
  writeFileSync(join(dir, "f"), "a\n")
  gitIn(dir, ["add", "-A"])
  gitIn(dir, ["commit", "-q", "-m", "a"])
  return { dir, sha: gitIn(dir, ["rev-parse", "HEAD"]) }
}

function worktreeAdd(repo: string, dir: string, branch: string, start?: string): void {
  gitIn(repo, ["worktree", "add", "-q", "-b", branch, dir, ...(start ? [start] : [])])
}

function commitIn(dir: string): string {
  writeFileSync(join(dir, "g"), "b\n")
  gitIn(dir, ["add", "-A"])
  gitIn(dir, ["commit", "-q", "-m", "b"])
  return gitIn(dir, ["rev-parse", "HEAD"])
}

// feat/x 브랜치에서 계획 폴더를 더한 저장소다. keep 이 거짓이면 그 폴더를 지운 뒤로 보고 계획 폴더 검사가 깨끗하다고 답한다
function planRepo(keep: boolean): { dir: string; sha: string } {
  const { dir } = commitRepo()
  gitIn(dir, ["checkout", "-q", "-b", "feat/x"])
  const plan = join(dir, "docs/features/demo/tasks/feat-x")
  mkdirSync(plan, { recursive: true })
  writeFileSync(join(plan, "phase-01.md"), "# 계획\n")
  gitIn(dir, ["add", "-A"])
  gitIn(dir, ["commit", "-q", "-m", "plan"])
  planAnswers.set(dir, keep ? LEFT : CLEAN)
  return { dir, sha: gitIn(dir, ["rev-parse", "HEAD"]) }
}

describe("worker-report", () => {
  for (const body of ["--long 은 긴 출력을 낸다\n둘째 줄", "-x 를 켜면 된다", "--full"]) {
    test(`본문이 ${JSON.stringify(body.split(" ")[0])} 로 시작해도 Orca 에 제목과 본문이 원문 그대로 간다`, async () => {
      const r = await report([`--body=${body}`])
      assert.equal(r.status, 0, r.stderr)
      const { flags, refusal } = readOrcaArgs(orcaArgv.at(-1)!)
      assert.equal(refusal, null)
      assert.equal(flags.get("body"), body)
      assert.equal(flags.get("subject"), body.split("\n")[0])
    })
  }

  test("send 가 실패하면 마지막 줄에 Orca 가 낸 오류 코드와 이유를 보인다", async () => {
    const refused = JSON.stringify({ ok: false, error: { code: "dispatch_run_mismatch", message: "Dispatch ctx_1 belongs to another Run." } }, null, 2)
    const r = await report(["--body", "보고"], refused, 1)
    assert.equal(r.status, 2)
    assert.equal(r.stderr.trim().split("\n").at(-1), "worker-report: send 가 실패했다: dispatch_run_mismatch: Dispatch ctx_1 belongs to another Run.")
  })

  test("본문 파일이나 본문 안의 경로가 옛 handoff/ 면 보내지 않고 옮긴 곳 안내와 함께 2 로 끝난다", async () => {
    const old = join(tmp, "handoff", "pr-12", "body.md")
    mkdirSync(join(tmp, "handoff", "pr-12"), { recursive: true })
    writeFileSync(old, "본문")
    const byFile = await report(["--body-file", old])
    assert.equal(byFile.status, 2, byFile.stderr)
    assert.match(byFile.stderr, /worker-report: 옛 handoff\/ 는 더 읽지 않는다/)
    // 정리가 이미 옮겨 옛 파일이 없어도 읽기 오류 대신 옮긴 곳을 알린다
    const moved = join(tmp, "from-workers", "pr-12", "body.md")
    mkdirSync(join(tmp, "from-workers", "pr-12"), { recursive: true })
    writeFileSync(moved, "본문")
    mkdirSync(join(tmp, "state"), { recursive: true })
    writeFileSync(join(tmp, "state", "from-workers-moves.json"), JSON.stringify({ migratedAt: "x", moves: [{ from: old, to: moved, at: "x" }] }))
    rmSync(old)
    const gone = await report(["--body-file", old])
    assert.equal(gone.status, 2, gone.stderr)
    assert.equal(gone.stderr.trim(), `worker-report: 옛 handoff/ 경로다: ${old}. 옮긴 곳: ${moved}`)
    const inBody = await report(["--body", `대신 게시할 본문: ${old}`])
    assert.equal(inBody.status, 2, inBody.stderr)
    assert.equal(inBody.log, "", "메일을 보내지 않는다")
  })

  test("--ready 는 준비됨 줄을 merge_ready 로 보내고 메시지 ID 를 낸다", async () => {
    const r = await report(["--ready", "42", "--head", SHA])
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stdout, /^REPORTED msg_r/)
    assert.match(r.log, /\[--type\]\[merge_ready\]/)
    assert.match(r.log, new RegExp(`\\[--body\\]\\[준비됨 #42, head ${SHA}\\]`))
    assert.match(r.log, /\[--task-id\]\[task_1\]\[--dispatch-id\]\[ctx_1\]/)
    // --head 를 주면 head 는 묻지 않고 계획 폴더 검사에 쓸 기준 브랜치와 선택을 적을 브랜치만 읽는다
    assert.match(r.ghLog, /^pulls\.viewJson 42 baseRefName,headRefName /)
    assert.doesNotMatch(r.ghLog, /headRefOid/)
  })

  test("--head 가 없으면 PR head 가 로컬 HEAD 와 같을 때 그 SHA 로 보낸다", async () => {
    const repo = commitRepo()
    const r = await report(["--ready", "42"], SENT, 0, repo.dir, { PR_FACTS: JSON.stringify({ headRefOid: repo.sha.toUpperCase() }) })
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.ghLog, /^pulls\.viewJson 42 headRefOid,headRefName,baseRefName /m)
    assert.match(r.log, new RegExp(`\\[--body\\]\\[준비됨 #42, head ${repo.sha}\\]`))
  })

  test("PR head 와 로컬 HEAD 가 다르고 PR 브랜치 이름도 없으면 보내지 않고 두 SHA 와 --head 안내와 함께 2 다", async () => {
    const repo = commitRepo()
    const remote = "a".repeat(40)
    const r = await report(["--ready", "42"], SENT, 0, repo.dir, { PR_FACTS: JSON.stringify({ headRefOid: remote, headRefName: "" }) })
    assert.equal(r.status, 2, r.stderr)
    assert.equal(r.log, "")
    assert.match(r.stderr, new RegExp(`PR #42 의 head ${remote} 와 로컬 HEAD ${repo.sha} 가 다르고 PR 의 브랜치 이름을 읽지 못했다`))
    assert.match(r.stderr, /push 하지 않았거나 PR 이 앞서 있다/)
    assert.match(r.stderr, new RegExp(`--head ${remote} 로 직접 넘길 수 있다`))
  })

  test("PR head 가 지금 폴더와 달라도 PR 브랜치를 체크아웃한 다른 워크트리의 HEAD 와 같으면 그 SHA 로 보낸다", async () => {
    const repo = commitRepo()
    const other = join(tmp, "feature-tree")
    worktreeAdd(repo.dir, other, "feat/x")
    const head = commitIn(other)
    const r = await report(["--ready", "42"], SENT, 0, repo.dir, { PR_FACTS: JSON.stringify({ headRefOid: head, headRefName: "feat/x" }) })
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.log, new RegExp(`\\[--body\\]\\[준비됨 #42, head ${head}\\]`))
  })

  test("PR 브랜치 워크트리의 HEAD 도 PR head 와 다르면 보내지 않고 그 워크트리와 --head 안내를 보인다", async () => {
    const repo = commitRepo()
    const other = join(tmp, "feature-tree")
    worktreeAdd(repo.dir, other, "feat/x")
    const remote = "a".repeat(40)
    const r = await report(["--ready", "42"], SENT, 0, repo.dir, { PR_FACTS: JSON.stringify({ headRefOid: remote, headRefName: "feat/x" }) })
    assert.equal(r.status, 2, r.stderr)
    assert.equal(r.log, "")
    assert.match(r.stderr, new RegExp(`feat/x 워크트리\\(.*feature-tree\\)의 HEAD ${repo.sha} 가 다르다`))
    assert.match(r.stderr, new RegExp(`--head ${remote} 로 직접 넘길 수 있다`))
  })

  test("PR 브랜치를 체크아웃한 워크트리가 없으면 보내지 않고 --head 로 직접 넘기는 길을 안내한다", async () => {
    const repo = commitRepo()
    const remote = "a".repeat(40)
    const r = await report(["--ready", "42"], SENT, 0, repo.dir, { PR_FACTS: JSON.stringify({ headRefOid: remote, headRefName: "feat/elsewhere" }) })
    assert.equal(r.status, 2, r.stderr)
    assert.equal(r.log, "")
    assert.match(r.stderr, /feat\/elsewhere 를 체크아웃한 워크트리가 없다/)
    assert.match(r.stderr, new RegExp(`--head ${remote} 로 직접 넘길 수 있다`))
  })

  test("PR 조회가 실패하면 선택을 적을 브랜치를 몰라 보내지 않고, head 만 읽지 못하면 경고하고 로컬 HEAD 로 보낸다", async () => {
    const repo = commitRepo()
    const failed = await report(["--ready", "42"], SENT, 0, repo.dir, { VIEW_FAILS: "1" })
    assert.equal(failed.status, 1, failed.stderr)
    assert.match(failed.stderr, /PR 42 의 브랜치를 읽지 못했다/)
    assert.doesNotMatch(failed.stderr, /로컬 HEAD 를 쓴다|확인하지 않고 보낸다/)
    assert.equal(failed.log, "")

    const bad = await report(["--ready", "7"], SENT, 0, repo.dir, { PR_FACTS: '{"headRefOid":"abc"}' })
    assert.equal(bad.status, 0, bad.stderr)
    assert.match(bad.stderr, /PR head 를 읽지 못해 로컬 HEAD 를 쓴다/)
    assert.match(bad.log, new RegExp(`준비됨 #7, head ${repo.sha}`))
  })

  test("로컬 HEAD 를 읽지 못하면 gh 를 부르지 않고 2 다", async () => {
    const bare = join(tmp, "empty")
    mkdirSync(bare)
    const r = await report(["--ready", "42"], SENT, 0, bare)
    assert.equal(r.status, 2, r.stderr)
    assert.match(r.stderr, /HEAD 를 읽지 못했다/)
    assert.equal(r.log, "")
    assert.equal(r.ghLog, "")
  })

  test("준비됨 보고는 기준 브랜치에 없는 계획 폴더가 남았으면 보내지 않고 지울 경로를 알린다", async () => {
    const { dir, sha } = planRepo(true)
    const r = await report(["--ready", "42"], SENT, 0, dir, { PR_FACTS: JSON.stringify({ headRefOid: sha, headRefName: "feat/x", baseRefName: "main" }) })
    assert.equal(r.status, 2, r.stderr)
    assert.equal(r.log, "")
    assert.match(r.stderr, /PR #42 에 기준 브랜치\(main\)에 없는 계획 폴더가 남아 준비됨을 보내지 않는다/)
    assert.match(r.stderr, /지울 계획 폴더: docs\/features\/demo\/tasks\/feat-x/)
    assert.match(r.stderr, /plan_folders\.ts --base main/)
    // 계획 폴더 검사는 PR 의 기준 브랜치로 지금 워크트리에서 돈다
    assert.deepEqual(planCalls, [["--base", "main", "--repo", dir]])
  })

  test("준비됨 보고는 계획 폴더를 지운 뒤면 그대로 보낸다", async () => {
    const { dir, sha } = planRepo(false)
    const r = await report(["--ready", "42", "--head", sha], SENT, 0, dir, { PR_FACTS: JSON.stringify({ baseRefName: "main" }) })
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.log, new RegExp(`\\[--body\\]\\[준비됨 #42, head ${sha}\\]`))
    assert.doesNotMatch(r.stderr, /계획 폴더/)
  })

  test("준비됨 보고는 --head 로 준 커밋을 체크아웃한 워크트리에서 계획 폴더를 본다", async () => {
    const { dir, sha: dirty } = planRepo(true)
    // 같은 저장소의 다른 워크트리에 계획 폴더가 없는 브랜치를 둔다
    const clean = join(tmp, "clean")
    worktreeAdd(dir, clean, "feat/clean", "main")
    const cleanSha = commitIn(clean)
    planAnswers.set(clean, CLEAN)
    const gh = { PR_FACTS: JSON.stringify({ baseRefName: "main" }) }
    // 지금 폴더에는 계획 폴더가 있어도, 보고할 커밋이 깨끗하면 보낸다
    const pass = await report(["--ready", "42", "--head", cleanSha], SENT, 0, dir, gh)
    assert.equal(pass.status, 0, pass.stderr)
    assert.match(pass.log, new RegExp(`준비됨 #42, head ${cleanSha}`))
    // 지금 폴더가 깨끗해도, 보고할 커밋에 계획 폴더가 남았으면 거절한다
    const refused = await report(["--ready", "42", "--head", dirty], SENT, 0, clean, gh)
    assert.equal(refused.status, 2, refused.stderr)
    assert.equal(refused.log, pass.log) // 같은 테스트의 fake 기록이 쌓인다. 거절은 보내지 않아 늘지 않는다
    assert.match(refused.stderr, /지울 계획 폴더: docs\/features\/demo\/tasks\/feat-x/)
    // 그 커밋을 체크아웃한 워크트리가 없으면 경고만 내고 보낸다
    const none = await report(["--ready", "42", "--head", SHA], SENT, 0, dir, gh)
    assert.equal(none.status, 0, none.stderr)
    assert.match(none.stderr, new RegExp(`head ${SHA} 를 체크아웃한 워크트리가 없어 계획 폴더를 확인하지 않고 보낸다`))
    // 보고할 커밋을 HEAD 로 둔 워크트리에서만 검사했다
    assert.deepEqual(
      planCalls.map((args) => args.at(-1)),
      [clean, dir],
    )
  })

  test("준비됨 보고는 계획 폴더 검사가 돌지 못하면 경고하고 보낸다", async () => {
    const repo = commitRepo()
    const r = await report(["--ready", "42", "--head", repo.sha], SENT, 0, repo.dir, { PR_FACTS: JSON.stringify({ baseRefName: "main" }) })
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stderr, /계획 폴더를 확인하지 못하고 보낸다\(plan_folders: origin\/main 를 받지 못했다\)/)
    assert.match(r.log, /준비됨 #42/)
  })

  test("계획 폴더 검사가 도중에 죽어 1 로 끝나면 폴더가 없다고 보지 않고, 확인하지 못했다고 알리고 보낸다", async () => {
    const { dir, sha } = planRepo(true)
    planAnswers.set(dir, { code: 1, stdout: "", stderr: "Error: Cannot find module './overlay_paths.ts'\n", timedOut: false })
    const r = await report(["--ready", "42", "--head", sha], SENT, 0, dir, { PR_FACTS: JSON.stringify({ baseRefName: "main" }) })
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stderr, /계획 폴더를 확인하지 못하고 보낸다\(Error: Cannot find module/)
  })

  test("PR 의 head 와 브랜치는 캐시에 남은 옛 값이 아니라 지금 값을 읽는다", async () => {
    const repo = commitRepo()
    for (const head of [[], ["--head", repo.sha]]) {
      const r = await report(["--ready", "42", ...head], SENT, 0, repo.dir, { PR_FACTS: JSON.stringify({ headRefOid: repo.sha }) })
      assert.equal(r.status, 0, r.stderr)
      const reads = r.calls.filter(({ method, args }) => method === "pulls.viewJson" && String(args[1]).includes("headRefName"))
      assert.deepEqual(
        reads.map(({ args }) => (args[2] as { cache?: boolean }).cache),
        [false],
      )
    }
  })

  test("수정 요청 Draft 기록이 깨졌으면 준비됨을 보내지 않고 선택도 저장하지 않은 채 1 로 끝난다", async () => {
    mkdirSync(join(tmp, "state"))
    writeFileSync(join(tmp, "state", "fix-drafts.json"), "{")
    const r = await report(["--ready", "42", "--head", SHA])
    assert.equal(r.status, 1, r.stderr)
    assert.match(r.stderr, /수정 요청 Draft 를 확인하지 못했다/)
    assert.deepEqual([r.log, recordEvents(tmp, "feat/x")], ["", []])
  })

  describe("독립 검증 선택", () => {
    const FACTS = { PR_FACTS: JSON.stringify({ headRefName: "feat/x", baseRefName: "main", state: "OPEN" }) }
    const events = () => recordEvents(tmp, "feat/x")
    const kinds = () => events().map((event) => event.type)
    const status = () => verificationState(events(), 42).status
    const ready = (choice: string, out = SENT, rc = 0) => report(["--ready", "42", "--head", SHA, "--verification", choice], out, rc, undefined, FACTS)

    test("needed 는 선택과 검증을 등록한 뒤 보내고, 막혔다는 사실과 할 일을 낸다", async () => {
      const r = await ready("needed")
      assert.equal(r.status, 0, r.stderr)
      assert.deepEqual([kinds(), status()], [["choice", "request"], "waiting"])
      assert.match(r.stdout, /VERIFICATION-HOLD #42 .*다음:[\s\S]*REPORTED msg_r/)
      assert.match(r.log, new RegExp(`준비됨 #42, head ${SHA}`))
    })

    test("검증을 모르는 옛 머지 큐가 그 PR 을 갖고 있으면, 검증 없이 머지될 수 있다고 알리고 보낸다", async () => {
      mkdirSync(join(tmp, "state", "queue-turn"), { recursive: true })
      writeFileSync(join(tmp, "state", "queue-turn", "4321.json"), JSON.stringify({ pid: 4321, prs: [42], pr: 42, phase: "체크 대기", since: "2026-12-02T00:00:00Z", held: [] }))
      processList = "4321 node merge_queue.ts --repo /x 42\n"
      const r = await report(["--ready", "42", "--head", SHA, "--verification", "needed"], SENT, 0, commitRepo().dir, FACTS)
      assert.equal(r.status, 0, r.stderr)
      assert.match(r.stderr, /^VERIFICATION-OLD-QUEUE 42 .*다음: `orch queue stop --pid 4321`/m)
      assert.match(r.stdout, /REPORTED msg_r/)
    })

    test("not-needed 는 선택만 적고 머지를 막지 않는다", async () => {
      const r = await ready("not-needed")
      assert.equal(r.status, 0, r.stderr)
      assert.deepEqual([kinds(), status()], [["choice"], "none"])
      assert.doesNotMatch(r.stdout, /VERIFICATION-HOLD/)
    })

    test("not-needed 는 이미 등록된 검증을 풀지 않고 막혀 있다고 알린다", async () => {
      putRecord(tmp, "feat/x", [request(42), assign(42)])
      const r = await ready("not-needed")
      assert.equal(r.status, 0, r.stderr)
      assert.equal(status(), "running")
      assert.match(r.stdout, /VERIFICATION-HOLD #42 독립 검증이 진행 중이다/)
    })

    test("통과한 뒤 앞 검증의 막는 지적이 합쳐졌으면 어느 쪽을 골라도 막혀 있다고 알린다", async () => {
      for (const choice of ["needed", "not-needed"]) {
        putRecord(tmp, "feat/x", [request(42), request(42, "r2"), assign(42, "r2"), pass(42, SHA, "r2"), fail(42, SHA, "r1", "found")])
        const r = await ready(choice)
        assert.equal(r.status, 0, r.stderr)
        assert.match(r.stdout, /VERIFICATION-HOLD #42 .*막는 지적이 합쳐졌다.*다음: .*orch verification request 42 /)
      }
    })

    test("유효한 통과가 있으면 needed 를 골라도 통과가 그대로다", async () => {
      putRecord(tmp, "feat/x", [request(42), assign(42), pass(42, SHA)])
      const r = await ready("needed")
      assert.equal(r.status, 0, r.stderr)
      assert.equal(status(), "passed")
      assert.doesNotMatch(r.stdout, /VERIFICATION-HOLD/)
    })

    test("전송이 실패해도 기록은 남고, 같은 명령을 다시 실행하면 검증이 늘지 않은 채 보낸다", async () => {
      assert.equal((await ready("needed", "boom", 1)).status, 2)
      const before = events()
      assert.equal(status(), "waiting")
      assert.equal((await ready("needed")).status, 0)
      assert.deepEqual(events(), before)
    })

    test("저장하지 못하면 보내지 않고 1 로 끝나며 할 일을 낸다", async () => {
      writeFileSync(putRecord(tmp, "feat/x", []), "{")
      const broken = await ready("needed")
      assert.equal(broken.status, 1)
      assert.match(broken.stderr, /저장하지 못해 준비됨을 보내지 않았다.*깨졌다[\s\S]*다음:/)
      const unread = await report(["--ready", "42", "--head", SHA, "--verification", "needed"], SENT, 0, undefined, { VIEW_FAILS: "1" })
      assert.equal(unread.status, 1)
      assert.match(unread.stderr, /PR 42 의 브랜치를 읽지 못했다/)
      assert.equal(broken.log + unread.log, "")
    })

    test("고르지 않으면 아무것도 읽거나 보내지 않고 2 로 거절하며, 출력의 두 명령은 그대로 실행하면 보고된다", async () => {
      const body = "HOLD: 리뷰 '대기' $HOME | 확인"
      const refused = await invoke([...IDS, "--ready", "42", "--head", SHA, "--body", body], SENT, 0, undefined, FACTS)
      assert.deepEqual([refused.status, refused.log, refused.ghLog, events()], [2, "", "", []])
      const commands = [...refused.stderr.matchAll(/^ {2}필요.*?: `(.*)`$/gm)].map((found) => shSplit(found[1]))
      assert.deepEqual(
        commands.map((command) => command.at(-1)),
        ["needed", "not-needed"],
      )
      for (const [command, expected] of [
        [commands[1], ["choice"]],
        [commands[0], ["choice", "choice", "request"]],
      ] as const) {
        const args = command.slice(command.indexOf("report") + 1)
        const sent = await invoke(args, SENT, 0, undefined, FACTS)
        assert.equal(sent.status, 0, sent.stderr)
        assert.ok(sent.log.includes(`[준비됨 #42, head ${SHA}\n${body}]`), sent.log)
        assert.deepEqual(kinds(), expected)
      }
    })

    test("모르는 값이거나 --ready 가 없으면 보내지 않고 2 다", async () => {
      assert.equal((await ready("maybe")).status, 2)
      const alone = await report(["--body", "x", "--verification", "needed"])
      assert.equal(alone.status, 2)
      assert.match(alone.stderr, /--ready 와 함께 준다/)
      assert.equal(alone.log, "")
    })
  })

  test("--body 는 둘째 줄부터 붙고 제목은 첫 줄이다", async () => {
    const r = await report(["--ready", "42", "--head", SHA, "--body", "HOLD: 리뷰 대기"])
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.log, new RegExp(`\\[--subject\\]\\[준비됨 #42, head ${SHA}\\]`))
    assert.match(r.log, /HOLD: 리뷰 대기\]/)
  })

  test("옛 설치본 경고가 stderr 에 섞이고 JSON 이 여러 줄이어도 메시지 ID 를 읽어 REPORTED 와 0 이다", async () => {
    const pretty = JSON.stringify({ ok: true, result: { message: { id: "msg_r" } } }, null, 2)
    const r = await report(["--ready", "42", "--head", SHA], pretty, 0, undefined, { FAKE_SEND_STDERR: "STALE-BUNDLE orch: /cache/0.201.0 는 현재 설치본과 다르다" })
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stdout, /^REPORTED msg_r/)
  })

  test("진행 메모로만 남은 응답은 PASSIVE 와 4 다", async () => {
    const r = await report(["--body", "검증 요청: #42"], PASSIVE)
    assert.match(r.log, /\[--type\]\[question\]/)
    assert.equal(r.status, 4)
    assert.match(r.stdout, /^PASSIVE/)
  })

  test("메시지 ID 가 없으면 메일로 갔는지 몰라 4 다", async () => {
    const r = await report(["--body", "검증 요청"], '{"ok":true,"result":{}}')
    assert.equal(r.status, 4)
    assert.match(r.stdout, /^PASSIVE/)
  })

  test("메시지 ID 가 있으면, 돌아온 본문에 진행 메모 안내와 같은 문구가 있어도 간 것이다", async () => {
    for (const body of ["passive progress note 안내를 고쳤다", "NOT delivered as mail 문구를 확인한다"]) {
      const r = await report(["--body", body], JSON.stringify({ ok: true, result: { message: { id: "msg_r", body } } }))
      assert.deepEqual([r.status, r.stdout], [0, "REPORTED msg_r\n"], body)
    }
  })

  test("recordedOnTask 가 있는 응답은 다른 ID 가 함께 있어도 진행 메모다", async () => {
    const r = await report(["--body", "검증 요청"], '{"ok":true,"result":{"recordedOnTask":"task_1","id":"note_1"}}')
    assert.deepEqual([r.status, r.stdout], [4, "PASSIVE\n"])
  })

  test("send 실패는 2 다", async () => {
    assert.equal((await report(["--body", "x"], '{"ok":false}', 1)).status, 2)
  })

  test("종료 코드가 0 이어도 응답이 ok: false 면 보내지 못한 것으로 보고 Orca 가 낸 이유와 함께 2 다", async () => {
    const refused = { id: "req_1", ok: false, error: { code: "dispatch_inactive", message: "Dispatch ctx_1 is not active." } }
    for (const out of [JSON.stringify(refused), JSON.stringify(refused, null, 2), JSON.stringify({ ...refused, result: { message: { id: "msg_r" } } })]) {
      const r = await report(["--body", "검증 요청"], out)
      assert.deepEqual([r.status, r.stdout], [2, ""], out)
      assert.equal(r.stderr.trim().split("\n").at(-1), "worker-report: send 가 실패했다: dispatch_inactive: Dispatch ctx_1 is not active.")
    }
  })

  test("응답 바깥쪽의 id 는 메시지 ID 로 읽지 않는다", async () => {
    for (const out of ['{"id":"req_1","ok":true}', '{"id":"req_1","ok":true,"result":{}}']) {
      const r = await report(["--body", "검증 요청"], out)
      assert.deepEqual([r.status, r.stdout], [4, "PASSIVE\n"], out)
    }
  })

  test("잘못된 PR 번호와 SHA, 빈 본문은 보내지 않고 2 다", async () => {
    for (const args of [["--ready", "abc", "--head", SHA], ["--ready", "1", "--head", "abc"], [], ["--head", SHA, "--body", "x"]]) {
      const r = await report(args)
      assert.equal(r.status, 2, args.join(" "))
      assert.equal(r.log, "")
    }
  })

  test("PR 번호 앞뒤에 다른 글자가 붙었거나 SHA 가 40자리를 넘으면, 코디네이터가 읽지 못할 준비됨을 보내지 않는다", async () => {
    for (const pr of ["#42", "42,43", "0", "https://github.com/o/r/pull/42"]) {
      const r = await report(["--ready", pr, "--head", SHA])
      assert.deepEqual([r.status, r.log, r.ghLog], [2, "", ""], pr)
    }
    for (const head of [`${SHA}b`, `b${SHA}`]) {
      const r = await report(["--ready", "42", "--head", head])
      assert.deepEqual([r.status, r.log], [2, ""], head)
    }
  })

  test("이름을 잘못 쓴 옵션이 있으면 나머지로 보내지 않고 2 다", async () => {
    const r = await report(["--body", "검증 요청", "--pr", "42"])
    assert.deepEqual([r.status, r.log], [2, ""])
    assert.match(r.stderr, /--pr/)
  })

  test("띄어 적은 본문이 목록 기호로 시작해도 옵션으로 읽지 않고 보낸다", async () => {
    const r = await report(["--body", "- 검증 요청: #42"])
    assert.equal(r.status, 0, r.stderr)
    assert.equal(readOrcaArgs(orcaArgv.at(-1)!).flags.get("body"), "- 검증 요청: #42")
  })

  test("--body-file 의 여러 줄 글을 끝의 줄바꿈만 떼고 보내며, 제목은 --subject 로 준 글이다", async () => {
    const file = join(tmp, "body.md")
    writeFileSync(file, "검증 요청: #42\n\n- 화면을 본다\n")
    const r = await report(["--body-file", file, "--subject", "화면 검증"])
    assert.equal(r.status, 0, r.stderr)
    const { flags } = readOrcaArgs(orcaArgv.at(-1)!)
    assert.deepEqual([flags.get("subject"), flags.get("body")], ["화면 검증", "검증 요청: #42\n\n- 화면을 본다"])
  })

  test("첫 줄이 빈 본문은 비어 있지 않은 첫 줄을 제목으로 쓰고 본문은 그대로 보낸다", async () => {
    const file = join(tmp, "body.md")
    writeFileSync(file, "\n  \r\n검증 요청: #42\n- 화면을 본다\n")
    for (const [args, body] of [
      [["--body-file", file], "\n  \r\n검증 요청: #42\n- 화면을 본다"],
      [["--body", "\n검증 요청: #42"], "\n검증 요청: #42"],
    ] as const) {
      const r = await report([...args])
      assert.equal(r.status, 0, r.stderr)
      const { flags } = readOrcaArgs(orcaArgv.at(-1)!)
      assert.deepEqual([flags.get("subject"), flags.get("body")], ["검증 요청: #42", body])
    }
  })

  test("본문 파일이 없거나 빈 줄뿐이거나 --body 와 겹치면, 보고할 글을 잃은 채 보내지 않고 2 다", async () => {
    const blank = join(tmp, "blank.md")
    const file = join(tmp, "body.md")
    writeFileSync(blank, "\n \n\n")
    writeFileSync(file, "파일의 글\n")
    for (const args of [
      ["--body-file", join(tmp, "missing.md")],
      ["--body-file", blank],
      ["--body", "인자의 글", "--body-file", file],
    ]) {
      const r = await report(args)
      assert.deepEqual([r.status, r.log], [2, ""], args.join(" "))
    }
  })

  test("빠진 필수 인자를 한 번에 모두 알리고 2 로 끝난다", async () => {
    const all = await invoke([])
    assert.equal(all.status, 2)
    assert.equal(all.log, "")
    assert.equal((all.stderr.match(/사용법:/g) ?? []).length, 1)
    assert.match(all.stderr, /worker-report: --from, --task-id, --dispatch-id 가 필요하다\. dispatch 머리말의 값을 쓴다/)

    const two = await invoke(["--task-id", "task_1", "--body", "x"])
    assert.equal(two.status, 2)
    assert.equal(two.log, "")
    assert.match(two.stderr, /worker-report: --from, --dispatch-id 가 필요하다\. dispatch 머리말의 값을 쓴다/)

    for (const [name, args] of [
      ["--from", ["--task-id", "task_1", "--dispatch-id", "ctx_1", "--body", "x"]],
      ["--task-id", ["--from", "term_w", "--dispatch-id", "ctx_1", "--body", "x"]],
      ["--dispatch-id", ["--from", "term_w", "--task-id", "task_1", "--body", "x"]],
    ] as const) {
      const one = await invoke([...args])
      assert.equal(one.status, 2, name)
      // Task 와 Dispatch 를 찾으려고 check 는 부를 수 있지만 send 는 하지 않는다
      assert.doesNotMatch(one.log, /\[send\]/, name)
      const line = one.stderr.split("\n").find((row) => row.startsWith("worker-report:")) ?? ""
      assert.equal(line, `worker-report: ${name} 가 필요하다. dispatch 머리말의 값을 쓴다`)
    }
  })
})

// Orca 조회, 띄운 기록, worker-list 로 빠진 dispatch 와 Task 를 찾는 길이다. 기본 동작은 fb-worker-default-ids.spec.ts 가 본다
describe("빠진 dispatch 와 Task 찾기", () => {
  const answer = (code: number, result: unknown): RunResult => ({ code, stdout: `${JSON.stringify({ ok: code === 0, result })}\n`, stderr: "", timedOut: false })
  const LIVE = answer(0, { runId: "run_x", dispatchId: "ctx_1" })
  const BOOM = answer(1, null)
  const LAUNCHED = () => join(tmp, "state", "launched-workers")
  let dir: string
  beforeEach(() => {
    dir = commitRepo().dir
  })

  // age 는 기록을 쓴 지 지난 초다
  function launched(dispatch: string, task: string, terminal: string, age: number): void {
    mkdirSync(LAUNCHED(), { recursive: true })
    const file = join(LAUNCHED(), `${dispatch}.json`)
    writeFileSync(file, JSON.stringify({ dispatch, task, terminal, worktree: dir, run: "run_x" }))
    const at = new Date(Date.UTC(2026, 11, 1) - age * 1000)
    utimesSync(file, at, at)
  }
  async function find(args: string[] = []) {
    const r = await invoke(["--from", "term_w", "--body", "확인 요청", ...args], SENT, 0, dir)
    const sent = orcaArgv.filter((argv) => argv[1] === "send").map((argv) => readOrcaArgs(argv).flags)
    return { ...r, to: sent.map((flags) => [flags.get("task-id"), flags.get("dispatch-id")]) }
  }

  test("준 --task-id 와 Task 가 다른 dispatch 로는 보내지 않는다", async () => {
    launched("ctx_1", "task_1", "term_w", 0)
    orcaAnswers.set("check", LIVE)
    const r = await find(["--task-id", "task_9"])
    assert.deepEqual([r.status, r.to], [2, []], r.stderr)
    assert.match(r.stderr, /맞는 dispatch 를 찾지 못했다/)
  })

  test("같은 터미널의 기록이 둘이어도 준 --task-id 의 dispatch 로 보낸다", async () => {
    launched("ctx_1", "task_1", "term_w", 60)
    launched("ctx_2", "task_2", "term_w", 0)
    orcaAnswers.set("check", BOOM)
    const r = await find(["--task-id", "task_2"])
    assert.deepEqual([r.status, r.to], [0, [["task_2", "ctx_2"]]], r.stderr)
  })

  test("같은 워크트리에 더 새로 띄운 worker 가 있어도 Orca 가 지금 dispatch 라고 답한 worker 의 보고는 보낸다", async () => {
    launched("ctx_1", "task_1", "term_w", 60)
    launched("ctx_2", "task_2", "term_other", 0)
    orcaAnswers.set("check", LIVE)
    const r = await find()
    assert.deepEqual([r.status, r.to], [0, [["task_1", "ctx_1"]]], r.stderr)
  })

  test("dispatch 는 찾았지만 Task 를 모르면, Task 없이 보내지 않고 찾은 dispatch 를 알린다", async () => {
    for (const [name, list] of [
      ["worker-list 조회 실패", BOOM],
      ["worker-list 에 그 dispatch 가 없음", answer(0, { workers: [{ dispatchId: "ctx_other", taskId: "task_other" }] })],
    ] as const) {
      orcaAnswers.set("check", LIVE).set("worker-list", list)
      const r = await find()
      assert.deepEqual([r.status, r.to], [2, []], `${name}: ${r.stderr}`)
      assert.match(r.stderr, /dispatch ctx_1 의 Task 를 찾지 못했다/, name)
    }
  })

  test("띄운 기록을 읽지 못하면 다른 워크트리의 dispatch 인지 몰라, Orca 가 답해도 보내지 않는다", async () => {
    mkdirSync(join(tmp, "state"))
    writeFileSync(LAUNCHED(), "폴더 자리에 있는 파일")
    orcaAnswers.set("check", LIVE).set("worker-list", answer(0, { workers: [{ dispatchId: "ctx_1", taskId: "task_1" }] }))
    const r = await find()
    assert.deepEqual([r.status, r.to], [2, []], r.stderr)
    assert.match(r.stderr, /띄운 기록을 읽지 못했다/)
  })
})

describe("진입점", () => {
  test("진입점은 orch worker report 를 worker-report.ts 에 같은 인자와 짧은 출력으로 넘긴다", async () => {
    const r = await throughEntry((start) => orch(["worker", "report", "--ready", "42", "--head", SHA], start), tmp)
    assert.equal(r.code, 0, r.stderr)
    assert.deepEqual(
      r.started.map((s) => [s.script, s.args, s.env.ORCH_OUTPUT]),
      [["worker/worker-report.ts", ["--ready", "42", "--head", SHA], "short"]],
    )
  })
})

test("준비됨 직전 명시한 head나 요청이 다르거나 조회가 실패하면 선택과 메일을 남기지 않는다", async () => {
  const current = evidence(42, SHA, "feat/x")
  const send = (read: () => typeof current, head = SHA) =>
    withReviewSource({ trust, read }, () =>
      report(["--ready", "42", "--head", head], SENT, 0, undefined, {
        PR_FACTS: JSON.stringify({ baseRefName: "main", headRefOid: SHA, isDraft: true, url: "https://github.com/owner/repo/pull/42", isCrossRepository: false }),
      }),
    )
  assert.equal((await send(() => current, "a".repeat(40))).status, 1)
  assert.equal(
    (
      await send(() => {
        throw new Error()
      })
    ).status,
    1,
  )
  current.request!.changes[0].requestId++
  assert.equal((await send(() => current)).status, 1)
  assert.deepEqual([orcaLog, recordEvents(tmp, "feat/x")], [[], []])
  current.request!.changes[0].requestId--
  assert.equal((await send(() => current)).status, 0)
  assert.match(orcaLog.join(" "), /merge_ready/)
})

test("같은 실행의 건너뛴 재시도로는 준비됨을 저장하거나 보내지 않는다", async () => {
  const current = skippedRetry(evidence(42, SHA, "feat/x"))
  const facts = { baseRefName: "main", headRefOid: SHA, url: "https://github.com/owner/repo/pull/42", isCrossRepository: false }
  const r = await withReviewSource({ trust, read: () => current }, () => report(["--ready", "42", "--head", SHA], SENT, 0, undefined, { PR_FACTS: JSON.stringify(facts) }))
  assert.equal(r.status, 1, r.stderr)
  assert.match(r.stderr, /재시도/)
  assert.deepEqual([orcaLog, recordEvents(tmp, "feat/x")], [[], []])
})

test("라벨과 변경 경로가 요구하는 검사 결과가 빠지면 준비됨을 보내지 않는다", async () => {
  const current = evidence(42, SHA, "feat/x")
  Object.assign(current, { labels: ["full"], files: ["src/a.ts"] })
  writeFileSync(join(tmp, "config.json"), JSON.stringify({ queue: { required_rules: [{ when: { label: "full", paths: ["src/**"] }, require: "integration" }] } }))
  const facts = { baseRefName: "main", headRefOid: SHA, url: "https://github.com/owner/repo/pull/42", isCrossRepository: false }
  const send = () => withReviewSource({ trust, read: () => current }, () => report(["--ready", "42", "--head", SHA], SENT, 0, undefined, { PR_FACTS: JSON.stringify(facts) }))
  const r = await send()
  assert.equal(r.status, 1, r.stderr)
  assert.match(r.stderr, /필수 검사/)
  assert.deepEqual([orcaLog, recordEvents(tmp, "feat/x")], [[], []])
  current.requiredChecks.push({ name: "integration", head: SHA, conclusion: "SUCCESS" })
  assert.equal((await send()).status, 0)
})

test("기준 브랜치의 필수 검사 누락과 규칙 조회 실패를 막고 목록을 명시하면 규칙을 조회하지 않는다", async () => {
  const current = evidence(42, SHA, "feat/x")
  const facts = { baseRefName: "main", headRefOid: SHA, url: "https://github.com/owner/repo/pull/42", isCrossRepository: false }
  const send = (rulesFail = false) =>
    withReviewSource({ trust, read: () => current }, () =>
      report(["--ready", "42", "--head", SHA], SENT, 0, undefined, { PR_FACTS: JSON.stringify(facts), BASE_CHECKS: JSON.stringify(["CI", "integration"]), RULES_FAIL: rulesFail ? "1" : undefined }),
    )
  const missing = await send()
  assert.equal(missing.status, 1, missing.stderr)
  assert.match(missing.stderr, /필수 검사/)
  assert.equal((await send(true)).status, 1)
  assert.deepEqual([orcaLog, recordEvents(tmp, "feat/x")], [[], []])
  writeFileSync(join(tmp, "config.json"), JSON.stringify({ queue: { required: [] } }))
  assert.equal((await send()).status, 1)
  writeFileSync(join(tmp, "config.json"), JSON.stringify({ queue: { required: ["CI"] } }))
  const explicit = await send(true)
  assert.equal(explicit.status, 0, explicit.stderr)
  assert.equal(
    explicit.calls.some((c) => c.method === "repos.requiredChecks"),
    false,
  )
})
