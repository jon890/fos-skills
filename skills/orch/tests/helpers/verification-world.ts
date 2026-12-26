// `orch verification` 테스트의 준비 도구. 임시 저장소, GitHub 메모리 모델, 가짜 Orca 와 git 으로 명령의 main 을 같은 프로세스에서 부른다.
// 메인 코디네이터는 Run `run_main` 의 터미널 `term_main` 이다. 구현 worker 는 ctx_impl, 검증 worker 는 ctx_a 와 ctx_b 다.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import type { TestContext } from "node:test"
import type { VerificationEvent } from "../../scripts/core/verifications.schema.ts"
import { registerRun } from "../../scripts/lib/coordinator/loop.ts"
import type { PrFacts } from "../../scripts/lib/github/port.ts"
import { withGitHub } from "../../scripts/lib/github/port.ts"
import { recordLaunch } from "../../scripts/lib/launch/launched.ts"
import type { Launch } from "../../scripts/lib/launch/launched-workers.schema.ts"
import { withRun } from "../../scripts/lib/proc.ts"
import type { RunOptions, RunResult, Runner } from "../../scripts/lib/proc.ts"
import { main } from "../../scripts/verification/orch-verification.ts"
import { emptyMemoryState, MemoryGitHub } from "../fixtures/github-memory-model.ts"
import { putRecord, recordEvents, recordFile } from "../fixtures/verification-events.ts"
import { inProcess } from "./in-process.ts"
import type { InProcessResult } from "./in-process.ts"
import { unknownFlag } from "./orca-flags.ts"
import { linkedWorktree, repoGit } from "./repo-git.ts"

export const BRANCH = "feat/x"
export const COMMIT = "a".repeat(40)

type Row = Record<string, unknown>
export type OrcaFacts = {
  // run-current 가 답하는 Run. null 이면 Run 에 묶이지 않은 셸이다
  current: string | null
  runs: Row[]
  terminals: Row[]
  workers: Row[]
  // Run 이 받은 메시지(check --all)
  messages: Row[]
  // 실패로 답할 명령(`run-current`, `run-list`, `worker-list`, `check`, `terminal list`, `send`)
  fail: string[]
  // 부른 명령의 이름과, 보낸 알림의 본문
  calls: string[]
  sent: string[]
}

const ok = (stdout: string): RunResult => ({ code: 0, stdout, stderr: "", timedOut: false })
const failed = (stderr: string, code = 1): RunResult => ({ code, stdout: "", stderr, timedOut: false })

export function verificationWorld(t: TestContext, prs: Record<string, PrFacts> = { "1": {} }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "verification-world-")))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const repo = join(root, "repo")
  const orch = join(repo, ".orch")
  for (const dir of [join(repo, ".git"), orch, join(root, "home"), join(root, "machine")]) mkdirSync(dir, { recursive: true })
  const worktrees: Record<string, string> = {}
  const worktree = (name: string, branch: string): string => {
    const dir = join(root, name)
    linkedWorktree(repo, dir)
    worktrees[branch] = dir
    return dir
  }
  const github = new MemoryGitHub(emptyMemoryState())
  for (const [number, over] of Object.entries(prs)) github.state.prs[number] = { headRefName: BRANCH, state: "OPEN", closedAt: null, isCrossRepository: false, ...over }
  const orca: OrcaFacts = {
    current: "run_main",
    runs: [{ id: "run_main", coordinator_handle: "term_main" }],
    terminals: [{ handle: "term_main", agentIdentity: "claude", connected: true }],
    workers: [],
    messages: [],
    fail: [],
    calls: [],
    sent: [],
  }
  const branches = new Set([BRANCH])
  const commits = new Set([COMMIT])
  let ps = ""
  // 테스트가 먼저 답할 git 명령. undefined 면 아래 기본 답을 쓴다
  let extraGit: (line: string) => RunResult | undefined = () => undefined
  const gitCalls: string[] = []
  let mainBranch = "main"

  function fakeOrca(args: string[]): RunResult {
    const name = args[0] === "orchestration" ? args[1] : `${args[0]} ${args[1]}`
    orca.calls.push(name)
    const refused = unknownFlag(args)
    if (refused) return refused
    if (orca.fail.includes(name)) return failed(JSON.stringify({ ok: false, error: "가짜 실패" }))
    const answers: Record<string, () => unknown> = {
      "run-current": () => ({ run: orca.current === null ? null : { id: orca.current } }),
      "run-list": () => ({ runs: orca.runs }),
      "run-show": () => ({ run: orca.runs.find((run) => run.id === args[args.indexOf("--id") + 1]) }),
      "terminal list": () => ({ terminals: orca.terminals }),
      send: () => ({ message: { id: `msg_${orca.sent.push(args[args.indexOf("--body") + 1])}` } }),
      check: () => ({ messages: orca.messages }),
      "worker-list": () => ({ workers: orca.workers, scope: { source: "all" }, page: {} }),
    }
    return answers[name] ? ok(JSON.stringify({ ok: true, result: answers[name]() })) : failed(`가짜 orca 가 모르는 명령: ${args.join(" ")}`)
  }

  function runner(argv: string[], opts: RunOptions, refuse: Runner): RunResult {
    if (argv[0] === "orca") return fakeOrca(argv.slice(1))
    if (basename(argv[0]) === "ps") return ok(ps)
    if (basename(argv[0]) !== "git") return refuse(argv, opts)
    const line = argv.join(" ")
    gitCalls.push(line)
    const extra = extraGit(line)
    if (extra) return extra
    const ref = /rev-parse --verify --quiet refs\/heads\/(\S+)$/.exec(line)
    if (ref) return branches.has(ref[1]) ? ok(`${COMMIT}\n`) : failed("")
    if (/rev-parse --verify --quiet refs\/remotes\//.test(line)) return failed("")
    const commit = /cat-file -e (\w+)\^\{commit\}$/.exec(line)
    if (commit) return commits.has(commit[1]) ? ok("") : failed("없는 커밋", 128)
    if (line.endsWith("worktree list --porcelain")) {
      return ok(
        [[repo, mainBranch], ...Object.entries(worktrees).map(([branch, dir]) => [dir, branch])].map(([dir, branch]) => `worktree ${dir}\nHEAD ${COMMIT}\nbranch refs/heads/${branch}\n`).join("\n"),
      )
    }
    return repoGit(refuse)(argv, opts)
  }

  const env = (terminal: string | null) => ({
    ORCA: "orca",
    ORCA_TERMINAL_HANDLE: terminal ?? undefined,
    HOME: join(root, "home"),
    ORCH_MACHINE_DIR: join(root, "machine"),
    ORCH_DIR: undefined,
    ORCH_OUTPUT: undefined,
  })

  const world = {
    root,
    repo,
    orch,
    orca,
    github,
    branches,
    commits,
    worktree,
    openInMain: (branch: string) => (mainBranch = branch),
    gitCalls,
    answerGit: (answer: typeof extraGit) => (extraGit = answer),
    setPs: (text: string) => (ps = text),
    // 비공개 낱말 목록을 적는다. 테스트가 끝나면 되돌린다
    words(...words: string[]) {
      const before = process.env.ORCH_PRIVATE_WORDS
      t.after(() => (before === undefined ? delete process.env.ORCH_PRIVATE_WORDS : (process.env.ORCH_PRIVATE_WORDS = before)))
      process.env.ORCH_PRIVATE_WORDS = join(root, "words.txt")
      writeFileSync(process.env.ORCH_PRIVATE_WORDS, words.map((word) => `${word}\n`).join(""))
    },
    launch: (over: Partial<Launch> & { dispatch: string }) =>
      withRun(
        (argv, opts = {}) => runner(argv, opts, () => failed("거절")),
        () => recordLaunch(repo, { terminal: null, worktree: repo, run: "run_main", branch: null, ...over }),
      ),
    register: (run = "run_main") =>
      withRun(
        (argv, opts = {}) => runner(argv, opts, () => failed("거절")),
        () => registerRun(repo, run, null),
      ),
    put: (...events: VerificationEvent[]) => putRecord(orch, BRANCH, events),
    events: () => recordEvents(orch, BRANCH),
    file: recordFile(orch, BRANCH),
    // 저장소의 함수를 그 터미널에서 부른 것처럼 돈다
    as: async <T>(terminal: string | null, action: () => Promise<T> | T, cwd = repo): Promise<T> => {
      let value: T | undefined
      const done = await inProcess(
        async () => {
          value = await withGitHub(github, action)
          return 0
        },
        { env: env(terminal), cwd, runner },
      )
      if (done.code !== 0) throw new Error(done.stderr)
      return value as T
    },
    run: (terminal: string | null, ...args: string[]): Promise<InProcessResult> => inProcess(() => withGitHub(github, () => main(args)), { env: env(terminal), cwd: repo, runner }),
  }
  return world
}

export type VerificationWorld = ReturnType<typeof verificationWorld>

// 구현 worker(ctx_impl)와 검증 worker 둘(ctx_a, ctx_b), 관련 없는 worker(ctx_other)를 띄운 저장소
export function staffed(t: TestContext, prs?: Record<string, PrFacts>): VerificationWorld {
  const w = verificationWorld(t, prs)
  w.register()
  w.launch({ dispatch: "ctx_impl", terminal: "term_impl", worktree: w.worktree("impl", BRANCH), branch: BRANCH })
  for (const name of ["a", "b", "other"]) w.launch({ dispatch: `ctx_${name}`, terminal: `term_${name}`, worktree: w.worktree(name, `verify/${name}`), branch: `verify/${name}` })
  return w
}

export function breakRecord(w: VerificationWorld): void {
  writeFileSync(w.put(), "{")
}
