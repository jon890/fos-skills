// cleanup-sweep.ts 테스트 가운데 검증 하위 에이전트가 `orch worktree verify-add` 로 만든 워크트리의 정리를 본다.
// 스펙: docs/features/repo/verify-worktree/spec.md 의 REQ3, REQ4. 가짜 실행 파일과 공통 도우미는 fixtures/cleanup-sweep.ts 가 소유한다.

import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { beforeEach, describe } from "node:test"
import { test } from "../../tests/helpers/repo-path-test.ts"
import { type Row, calls, exists, fx, git, gone, has, idleShell, inWorld, lacks, runSweep, runSweepFull, worktree } from "../../tests/fixtures/cleanup-sweep.ts"
import { breakLaunch } from "../../tests/fixtures/temp-worktrees.ts"
import { orchWord } from "../lib/commands.ts"
import { shQuote } from "../lib/py.ts"
import { stateFile } from "../lib/state-layout.ts"
import { recordLaunch } from "../lib/launch/launched.ts"
import { withVerificationLock, verificationFile } from "../lib/verification/store.ts"
import { VERIFY_MERGED_MS, VERIFY_TTL_MS, readVerifyRecord, verifyPath, writeVerifyRecord } from "../lib/cleanup/verify-records.ts"

const HOUR = 60 * 60 * 1000

// 메모리 git 은 커밋과 시각을 담은 reflog, 서브모듈 옵션을 모른다. 그 두 꼴만 여기서 답한다.
// headLog 는 워크트리 경로에서 HEAD 가 거쳐 간 [커밋, 몇 ms 전]으로, 최근 것부터 둔다. 없는 경로는 읽지 못한 것이다
const headLog = new Map<string, [string, number][]>()

beforeEach(() => {
  headLog.clear()
  const git = fx.git
  const run = git.run.bind(git)
  // reflog 의 시각은 읽을 때마다 같아야 한다
  const now = Date.now()
  git.run = (args, call) => {
    if (!args.includes("--format=%H %gd"))
      return run(
        args.filter((arg) => arg !== "--ignore-submodules=none"),
        call,
      )
    const log = headLog.get(args[1])
    const lines = (log ?? []).map(([sha, ago]) => `${sha} HEAD@{${Math.floor((now - ago) / 1000)}}\n`)
    return { code: log ? 0 : 128, stdout: lines.join(""), stderr: "", timedOut: false }
  }
})

// 남긴다는 줄이 알리는, 직접 지우는 명령
const removeWord = (name: string) => `${orchWord()} worktree verify-remove --name ${name} --repo ${shQuote(fx.repo)}`

// 검증 워크트리를 만든다. ageMs 가 있으면 그만큼 전에 만든 기록을 남긴다. null 이면 기록 없이 만든다(옛 워크트리)
function verifyWorktree(name: string, ageMs: number | null): string {
  const path = verifyPath(fx.repo, name)
  git("-C", fx.repo, "worktree", "add", "-q", "--detach", path, "origin/main")
  if (ageMs !== null) {
    const sha = git("-C", path, "rev-parse", "HEAD")
    writeVerifyRecord(fx.repo, { name, path, sha, at: new Date(Date.now() - ageMs).toISOString(), session: "sess-1" })
    headLog.set(path, [[sha, ageMs]])
  }
  return path
}

describe("기록한 검증 워크트리", () => {
  test("기록이 있고 6시간이 지났고 쓰는 프로세스가 없으면 워크트리와 기록을 지운다", async () => {
    const path = verifyWorktree("old", VERIFY_TTL_MS + HOUR)
    const out = await runSweep(["--apply"])
    gone(path, out)
    has(out, `검증 워크트리 삭제 ${path}`)
    assert.equal(readVerifyRecord(fx.repo, "old"), null, "기록도 지워야 한다")
  })

  test("설치한 의존성이나 빌드 산출물이 있어도 지운다", async () => {
    const path = verifyWorktree("built", VERIFY_TTL_MS + HOUR)
    writeFileSync(join(path, "build-output.txt"), "x")
    const out = await runSweep(["--apply"])
    gone(path, out)
  })

  test("dry-run 은 지울 것만 내고 남긴다", async () => {
    const path = verifyWorktree("dry", VERIFY_TTL_MS + HOUR)
    const out = await runSweep()
    exists(path, out)
    has(out, `검증 워크트리를 지울 것 ${path}`)
    assert.ok(readVerifyRecord(fx.repo, "dry"))
  })

  test("6시간이 지나지 않았으면 남긴다", async () => {
    const path = verifyWorktree("fresh", HOUR / 2)
    const out = await runSweep(["--apply"])
    exists(path, out)
    has(out, `남김 검증 워크트리 ${path}`)
    has(out, "6시간이 지나지 않았다")
    assert.ok(readVerifyRecord(fx.repo, "fresh"))
  })

  test("그 경로의 하위 폴더를 작업 폴더로 쓰는 프로세스가 있으면 남긴다", async () => {
    const path = verifyWorktree("held", VERIFY_TTL_MS + HOUR)
    const sub = join(path, "packages", "a")
    mkdirSync(sub, { recursive: true })
    fx.held = [sub]
    const out = await runSweep(["--apply"])
    exists(path, out)
    has(out, "그 경로를 쓰는 프로세스 1 개")
  })

  test("--run 으로 돌린 정리에서도 worker 행 없이 지운다", async () => {
    const path = verifyWorktree("run", VERIFY_TTL_MS + HOUR)
    const out = await runSweep(["--run", "run_x", "--apply"])
    gone(path, out)
    lacks(out, `건너뜀 ${path}: 이 Run 의 워크트리가 아니다`)
  })

  test("같은 경로에 띄우기 기록(PR 전 검증 worker)이 있으면 기록으로 지우지 않는다", async () => {
    const path = verifyWorktree("worker", VERIFY_TTL_MS + HOUR)
    writeFileSync(join(path, "work.txt"), "x")
    recordLaunch(fx.repo, { dispatch: "ctx_v", terminal: null, worktree: path, run: null, spec: null })
    const out = await runSweep(["--apply"])
    exists(path, out)
    lacks(out, `검증 워크트리 삭제 ${path}`)
    lacks(out, `옛 검증 워크트리 ${path}`)
  })

  test("띄우기 기록을 읽지 못하면 그 경로를 쓰는 worker 가 있는지 몰라 지우지 않는다", async () => {
    const path = verifyWorktree("broken", VERIFY_TTL_MS + HOUR)
    recordLaunch(fx.repo, { dispatch: "ctx_v", terminal: null, worktree: path, run: null, spec: null })
    const file = breakLaunch("ctx_v")
    const out = await runSweep(["--apply"])
    exists(path, out)
    has(out, file)
  })

  test("같은 경로를 쓰는 worker 가 살아 있으면 6시간이 지났어도 지우지 않는다", async () => {
    const path = verifyWorktree("busy", VERIFY_TTL_MS + HOUR)
    fx.workers = [{ dispatchId: "ctx_live", dispatchStatus: "running", workerState: "ready", resource: { worktreeId: `x::${path}` } }]
    fx.allWorkers = fx.workers
    const out = await runSweep(["--run", "run_x", "--apply"])
    exists(path, out)
    has(out, "ctx_live")
  })

  test("만든 시각을 읽을 수 없거나 git 이 지우지 못하면 워크트리와 기록을 남긴다", async () => {
    const undated = verifyWorktree("undated", VERIFY_TTL_MS + HOUR)
    writeVerifyRecord(fx.repo, { ...readVerifyRecord(fx.repo, "undated")!, at: "모름" })
    const stuck = verifyWorktree("stuck", VERIFY_TTL_MS + HOUR)
    const run = fx.git.run
    fx.git.run = (args, call) => (args.includes("remove") && args.includes(stuck) ? { code: 128, stdout: "", stderr: "fatal: 지우지 못한다\n", timedOut: false } : run(args, call))
    const out = await runSweep(["--apply"])
    exists(undated, out)
    exists(stuck, out)
    has(out, `남김 검증 워크트리 ${stuck} (기록 stuck): 삭제 실패: fatal: 지우지 못한다`)
    assert.ok(readVerifyRecord(fx.repo, "stuck"), out)
  })

  test("워크트리가 사라진 기록은 지운다", async () => {
    const path = verifyWorktree("vanished", HOUR)
    git("-C", fx.repo, "worktree", "remove", "--force", path)
    const out = await runSweep(["--apply"])
    has(out, "검증 워크트리 기록 정리 vanished")
    assert.equal(readVerifyRecord(fx.repo, "vanished"), null)
  })
})

describe("기록한 검증 워크트리에 열린 Orca 터미널", () => {
  const expired = (name: string) => verifyWorktree(name, VERIFY_TTL_MS + HOUR)

  // 그 워크트리에 자식 없는 로그인 셸 하나가 열려 있다. 기본은 마지막 출력이 2시간 전이다
  function openShell(path: string, entry: Row = {}, child = false): void {
    fx.terminals = [{ handle: "term_shell", worktreePath: path, lastOutputAt: Date.now() - 2 * HOUR, ...entry }]
    fx.processes = idleShell(path, "term_shell", child).processes
  }

  async function keeps(path: string, ...reasons: string[]): Promise<void> {
    const out = await runSweep(["--apply"])
    exists(path, out)
    has(out, `남김 검증 워크트리 ${path}`)
    for (const reason of reasons) has(out, reason)
    lacks(calls(), "terminal close")
    assert.ok(readVerifyRecord(fx.repo, basename(path).replace(/^verify-/, "")), "기록도 남아야 한다")
  }

  test("셸이 다른 폴더로 옮겨 가 프로세스가 없어도 터미널이 열려 있으면 남긴다", async () => {
    const path = expired("moved-shell")
    openShell(path)
    fx.processes = idleShell(fx.tmp).processes
    await keeps(path, "Orca 터미널이 있다(term_shell)")
  })

  test("Orca 가 다시 연 빈 셸뿐이면 그 터미널을 닫고 지운다", async () => {
    const path = expired("idle-shell")
    openShell(path)
    const dry = await runSweep()
    exists(path, dry)
    has(dry, "유휴 셸 터미널을 닫을 것 term_shell")
    has(dry, `검증 워크트리를 지울 것 ${path}`)
    lacks(calls(), "terminal close")
    const out = await runSweep(["--apply"])
    gone(path, out)
    has(calls(), "orca terminal close --terminal term_shell")
    assert.equal(readVerifyRecord(fx.repo, "idle-shell"), null)
  })

  test("도는 명령, 에이전트, 1시간 안의 출력이 있거나 출력 시각을 모르는 터미널은 닫지 않고 남긴다", async () => {
    const path = expired("used-shell")
    openShell(path, {}, true)
    await keeps(path, "자식이 있는 셸 501")
    openShell(path, { agentIdentity: "claude" })
    await keeps(path, "에이전트 터미널 term_shell")
    openShell(path, { lastOutputAt: Date.now() - HOUR / 2 })
    await keeps(path, "최근 1시간 안에 출력이 있는 터미널이 있다")
    openShell(path, { lastOutputAt: undefined })
    await keeps(path, "터미널의 마지막 출력 시각을 알 수 없다")
  })

  test("다른 터미널에서 그 폴더로 들어온 셸이 더 있으면 빈 셸도 닫지 않는다", async () => {
    const path = expired("extra-shell")
    openShell(path)
    fx.processes.push({ pid: 503, ppid: 1, cwd: path, command: "-/bin/zsh -l" })
    await keeps(path, "그 경로를 쓰는 프로세스 2 개")
  })

  test("Orca 밖에서 그 폴더로 들어온 셸은 터미널의 셸로 보지 않는다", async () => {
    const path = expired("outside-shell")
    openShell(path)
    fx.processes = [
      { pid: 500, ppid: 1, cwd: "/", command: "/Applications/iTerm.app/Contents/MacOS/iTerm2" },
      { pid: 501, ppid: 500, cwd: path, command: "-/bin/zsh -l" },
    ]
    await keeps(path, "그 경로를 쓰는 프로세스 1 개")
  })

  test("사용자가 넘겨받은 터미널, 살아 있는 worker 의 터미널, 소유를 읽지 못한 터미널은 닫지 않고 남긴다", async () => {
    const path = expired("owned-shell")
    openShell(path)
    const row = (dispatchStatus: string, ownershipState: string) => ({
      dispatchId: "ctx_t",
      dispatchStatus,
      agentTerminalHandle: "term_shell",
      resource: { terminalHandle: "term_shell", ownershipState },
    })
    fx.runs = { other: [row("completed", "user_owned")] }
    await keeps(path, "사용자 보유 터미널")
    fx.runs = { other: [row("dispatched", "owned")] }
    await keeps(path, "살아 있는 dispatch 가 경로를 쓴다 (ctx_t)")
    fx.runs = null
    fx.scope = "bound"
    await keeps(path, "dispatch 상태와 터미널 소유 상태 조회 실패")
  })

  test("지울 다른 조건을 채우지 못하면 빈 셸도 닫지 않는다", async () => {
    const path = expired("outer-shell")
    git("-C", fx.repo, "worktree", "add", "-q", "--detach", join(path, "nested", "inner"), "origin/main")
    openShell(path)
    await keeps(path, "안에 다른 워크트리가 있다")
  })

  // 새로 만든 파일을 git add 한다
  function stage(path: string): void {
    writeFileSync(join(path, "note.txt"), "고침")
    git("-C", path, "add", "note.txt")
  }

  const rebaseDir = (path: string) => join(fx.repo, ".git/worktrees", basename(path), "rebase-merge")

  // 변경을 치워 둔 rebase 가 멈춘 꼴을 만든다
  function stopRebase(path: string): void {
    mkdirSync(rebaseDir(path), { recursive: true })
    writeFileSync(join(rebaseDir(path), "autostash"), "1".repeat(40))
  }

  test("커밋 안 된 변경이 있으면 6시간이 지났어도 빈 셸을 닫지 않고 남긴다", async () => {
    const path = expired("dirty-shell")
    openShell(path)
    stage(path)
    await keeps(path, "git 이 추적하는 파일에 변경이 있다")
  })

  test("멈춘 작업이 있으면 6시간이 지났어도 빈 셸을 닫지 않고 남긴다", async () => {
    const path = expired("stopped-shell")
    openShell(path)
    stopRebase(path)
    await keeps(path, "진행 중인 rebase")
  })

  for (const [name, leave, reason, clear] of [
    ["커밋 안 된 변경이", stage, "git 이 추적하는 파일에 변경이 있다", (path: string) => git("-C", path, "reset", "-q", "--hard")],
    ["멈춘 작업이", stopRebase, "진행 중인 rebase", (path: string) => rmSync(rebaseDir(path), { recursive: true })],
  ] as const)
    test(`빈 셸을 닫는 사이 ${name} 생기면 남기고, 셸이 없는 다음 실행에서도 없어질 때까지 남긴다`, async () => {
      const path = expired("late-work")
      openShell(path)
      fx.answers.set(join(fx.bin, "orca"), (args) => {
        if (args[1] === "close") leave(path)
        return null
      })
      const first = await runSweep(["--apply"])
      has(calls(), "orca terminal close --terminal term_shell")
      exists(path, first)
      has(first, reason)
      fx.answers.clear()
      fx.terminals = []
      fx.processes = []
      const second = await runSweep(["--apply"])
      exists(path, second)
      has(second, reason)
      clear(path)
      gone(path, await runSweep(["--apply"]))
    })

  // 워크트리에서 어느 브랜치에도 없는 커밋을 만든다
  function commitInside(path: string): void {
    git("-C", path, "commit", "-q", "--allow-empty", "-m", "확인하는 사이의 커밋")
    headLog.set(path, [[git("-C", path, "rev-parse", "HEAD"), 0], ...headLog.get(path)!])
  }

  // 확인하는 사이 셸이 끝나고 그 전에 work 를 남긴 꼴. checked 면 정리가 변경을 확인한 다음, 아니면 확인을 시작하며 터미널 목록을 읽을 때 일어난다
  function shellEnds(path: string, work: (path: string) => void, checked: boolean): () => boolean {
    const file = join(fx.tmp, "state.json")
    const run = fx.git.run.bind(fx.git)
    let statusRead = false
    let listed = 0
    let ended = false
    fx.git.run = (args, call) => {
      if (args[1] === path && args.includes("status")) statusRead = true
      return run(args, call)
    }
    fx.answers.set(join(fx.bin, "orca"), (args) => {
      // 첫 목록은 정리를 시작할 때 읽는다
      if (ended || args[0] !== "terminal" || args[1] !== "list" || ++listed < 2 || (checked && !statusRead)) return null
      ended = true
      work(path)
      writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), terminals: [], processes: [] }))
      return null
    })
    return () => ended
  }

  for (const [checked, when] of [
    [false, "겹친 다른 정리가 먼저 셸을 닫았고"],
    [true, "변경이 없는 것을 확인한 뒤 사용자가 셸을 끝냈고"],
  ] as const)
    for (const [what, work, reason] of [
      ["변경이", stage, "git 이 추적하는 파일에 변경이 있다"],
      ["커밋이", commitInside, "확인하는 사이 HEAD 를 옮겼다"],
    ] as const)
      test(`${when} 그사이 ${what} 생겼으면 남긴다`, async () => {
        const path = expired("raced")
        openShell(path)
        const ended = shellEnds(path, work, checked)
        await keeps(path, reason)
        assert.ok(ended(), "셸이 끝나는 순서까지 가야 한다")
      })

  test("끝난 것이 확인된 터미널은 열린 것으로 세지 않고, 끊겼지만 끝났는지 모르면 남긴다", async () => {
    const path = expired("exited-shell")
    fx.terminals = [{ handle: "term_lost", worktreePath: path, connected: false }]
    await keeps(path, "Orca 터미널이 있다(term_lost)")
    fx.terminals = [{ handle: "term_odd", worktreePath: path, connected: true, verdict: "exited" }]
    await keeps(path, "Orca 터미널이 있다(term_odd)")
    fx.terminals = [
      { handle: "term_done", worktreePath: path, connected: false, verdict: "exited" },
      { handle: "term_old", worktreePath: path, connected: false, status: "exited" },
    ]
    const out = await runSweep(["--apply"])
    gone(path, out)
    lacks(calls(), "terminal close")
  })

  // 소유를 조회하는 사이에 터미널과 프로세스가 바뀐다
  function duringLookup(change: (state: { terminals: Row[]; processes: Row[] }) => void): void {
    const file = join(fx.tmp, "state.json")
    let changed = false
    fx.answers.set(join(fx.bin, "orca"), (args) => {
      if (args[0] === "orchestration" && !changed) {
        changed = true
        const state = JSON.parse(readFileSync(file, "utf8"))
        change(state)
        writeFileSync(file, JSON.stringify(state))
      }
      return null
    })
  }

  test("소유를 조회하는 사이 그 셸에서 명령을 시작하면 닫지 않고 남긴다", async () => {
    const path = expired("late-command")
    openShell(path)
    duringLookup((state) => state.processes.push({ pid: 502, ppid: 501, cwd: path, command: "npm test" }))
    await keeps(path, "자식이 있는 셸 501")
  })

  test("소유를 조회하는 사이 열린 터미널은 소유를 보지 않았으므로 닫지 않고 남긴다", async () => {
    const path = expired("late-terminal")
    openShell(path)
    duringLookup((state) => {
      state.terminals.push({ handle: "term_new", worktreePath: path, lastOutputAt: Date.now() - 2 * HOUR })
      state.processes.push({ pid: 503, ppid: 1, cwd: path, command: "-/bin/zsh -l" })
    })
    await keeps(path, "확인하는 사이 터미널이 열렸다(term_new)")
  })

  test("닫은 뒤에도 터미널이 남으면 지우지 않는다", async () => {
    const path = expired("stuck-shell")
    openShell(path)
    fx.closeNoop = true
    const out = await runSweep(["--apply"])
    exists(path, out)
    has(out, "빈 셸을 닫은 뒤에도 Orca 터미널이 있다(term_shell)")
  })

  test("빈 셸을 닫는 사이 워크트리에 어느 브랜치에도 없는 커밋이 생기면 남긴다", async () => {
    const path = expired("late-commit")
    openShell(path)
    fx.answers.set(join(fx.bin, "orca"), (args) => {
      if (args[1] === "close") {
        git("-C", path, "commit", "-q", "--allow-empty", "-m", "닫는 사이의 커밋")
        headLog.set(path, [[git("-C", path, "rev-parse", "HEAD"), VERIFY_TTL_MS + HOUR], ...headLog.get(path)!])
      }
      return null
    })
    const out = await runSweep(["--apply"])
    exists(path, out)
    has(out, "로 움직였다")
  })

  test("지우기 직전에 터미널 목록을 읽지 못하면 남긴다", async () => {
    const path = expired("unread-terminals")
    let listed = 0
    // 정리를 시작할 때는 읽었다
    fx.answers.set(join(fx.bin, "orca"), (args) => (args[0] === "terminal" && args[1] === "list" && ++listed > 1 ? { code: 1, stdout: "", stderr: "orca: 응답 없음\n", timedOut: false } : null))
    await keeps(path, "터미널 목록 조회 실패")
  })

  test("워크트리와 다른 표기의 경로로 열린 터미널은 빈 셸이어도 닫지 않고, 닫으면 다음 실행에서 치운다고 안내한다", async () => {
    const path = expired("aliased")
    symlinkSync(dirname(path), join(fx.tmp, "alias"))
    openShell(path, { worktreePath: join(fx.tmp, "alias", basename(path)) })
    await keeps(path, "worker 의 것인지 확인하지 못했다 (term_shell). 다음: 쓰지 않는 터미널이면 닫는다. 닫으면 다음 실행에서 다시 보고 치운다")
  })

  test("경로가 빈 터미널은 정리를 실행한 폴더의 터미널로 세지 않는다", async () => {
    const path = expired("empty-path")
    fx.terminals = [{ handle: "term_lost", worktreePath: "" }]
    // 도우미가 정리 앞뒤로 작업 폴더를 정하므로 정리가 orca 를 처음 부를 때 옮긴다
    fx.answers.set(join(fx.bin, "orca"), () => {
      if (existsSync(path)) process.chdir(path)
      return null
    })
    const out = await runSweep(["--apply"])
    gone(path, out)
    lacks(calls(), "terminal close")
  })
})

describe("6시간을 기다리지 않는 정리", () => {
  const MINUTE = 60 * 1000

  // 원격에 있지만 기준 브랜치에는 없는 커밋으로 검증 워크트리를 만든다
  function branchVerify(name: string, ageMs: number): { path: string; sha: string } {
    const source = worktree(`feat-${name}`)
    const sha = git("-C", source, "rev-parse", "HEAD")
    const path = verifyPath(fx.repo, name)
    git("-C", fx.repo, "worktree", "add", "-q", "--detach", path, sha)
    writeVerifyRecord(fx.repo, { name, path, sha, at: new Date(Date.now() - ageMs).toISOString(), session: "sess-1" })
    headLog.set(path, [[sha, ageMs]])
    return { path, sha }
  }

  type Step = "request" | "assign" | "result"

  // 검증 하나(round)의 사건을 적는다. 기본은 요청, 담당, 결과가 모두 agoMs 전에 적힌 끝난 검증이다
  function recordRound(commit: string, agoMs: number, opts: { verdict?: "pass" | "fail"; steps?: Step[]; branch?: string; pr?: number | null } = {}): void {
    const { verdict = "pass", steps = ["request", "assign", "result"], branch = "feat/result", pr = null } = opts
    const at = new Date(Date.now() - agoMs).toISOString()
    const round = `round-${randomUUID()}`
    const events = {
      request: { type: "request", source: "command", key: "k", reason: "이유" },
      assign: { type: "assign", assignee: { kind: "agent", run: "run_x" } },
      result: { type: "result", commit, verdict, required: "all", blocking: verdict === "pass" ? "none" : "found", evidence: "근거" },
    } as const
    inWorld(() => withVerificationLock(fx.repo, branch, (record) => record.append(...steps.map((step) => ({ id: randomUUID(), at, pr, round, ...events[step] })))))
  }

  // 만든 커밋과 다른 커밋으로 HEAD 를 옮긴다. pushed 면 그 커밋이 원격에 있다
  function move(path: string, name: string, pushed: boolean, agoMs: number): string {
    const next = worktree(`next-${name}`, { push: pushed })
    const sha = git("-C", next, "rev-parse", "HEAD")
    git("-C", path, "checkout", "-q", "--detach", sha)
    headLog.set(path, [[sha, agoMs], ...headLog.get(path)!])
    return sha
  }

  // 검증 워크트리에서 커밋하고 앞 커밋으로 돌아온다. 그 커밋은 HEAD reflog 에만 남는다
  function strayCommit(path: string, agoMs: number): string {
    const before = git("-C", path, "rev-parse", "HEAD")
    git("-C", path, "commit", "-q", "--allow-empty", "-m", "검증 중에 만든 커밋")
    const stray = git("-C", path, "rev-parse", "HEAD")
    git("-C", path, "checkout", "-q", "--detach", before)
    headLog.set(path, [[before, agoMs], [stray, agoMs], ...headLog.get(path)!])
    return stray
  }

  for (const verdict of ["pass", "fail"] as const) {
    test(`만든 뒤 HEAD 의 결과(${verdict})가 적혔으면 바로 지운다`, async () => {
      const { path, sha } = branchVerify("result", 10 * MINUTE)
      recordRound(sha, MINUTE, { verdict })
      const dry = await runSweep()
      exists(path, dry)
      has(dry, `검증 워크트리를 지울 것 ${path}`)
      const out = await runSweep(["--apply"])
      gone(path, out)
      assert.equal(readVerifyRecord(fx.repo, "result"), null)
    })
  }

  test("만들기 전에 적힌 결과와 다른 커밋의 결과로는 지우지 않는다", async () => {
    const { path, sha } = branchVerify("stale", 10 * MINUTE)
    recordRound(sha, 20 * MINUTE)
    recordRound(git("-C", fx.repo, "rev-parse", "origin/main"), MINUTE)
    const out = await runSweep(["--apply"])
    exists(path, out)
    has(out, "6시간이 지나지 않았다")
  })

  test("검증 기록을 읽지 못하면 결과가 없는 것으로 보고 남긴다", async () => {
    const { path, sha } = branchVerify("broken", 10 * MINUTE)
    recordRound(sha, MINUTE)
    verificationFile(fx.repo, "feat/result").write((file) => writeFileSync(file, "{ 깨진 기록"))
    const out = await runSweep(["--apply"])
    exists(path, out)
    has(out, "6시간이 지나지 않았다")
    has(out, "읽지 못한 검증 기록 1개")
  })

  test("기준 브랜치에 들어간 HEAD 는 만든 지 1시간이 지나야 지운다", async () => {
    const before = verifyWorktree("merged-new", VERIFY_MERGED_MS - MINUTE)
    const after = verifyWorktree("merged-old", VERIFY_MERGED_MS + MINUTE)
    const out = await runSweep(["--apply"])
    exists(before, out)
    gone(after, out)
  })

  test("기준 브랜치에 없는 HEAD 는 결과가 없으면 1시간이 지나도 남긴다", async () => {
    const { path } = branchVerify("open", VERIFY_MERGED_MS + MINUTE)
    exists(path, await runSweep(["--apply"]))
  })

  test("움직인 HEAD 가 원격에 있으면 6시간 뒤에 지우고, 그 HEAD 의 결과가 있으면 바로 지운다", async () => {
    const old = branchVerify("moved-old", VERIFY_TTL_MS + HOUR)
    move(old.path, "moved-old", true, VERIFY_TTL_MS + MINUTE)
    const fresh = branchVerify("moved-fresh", 10 * MINUTE)
    recordRound(move(fresh.path, "moved-fresh", true, 5 * MINUTE), MINUTE)
    const out = await runSweep(["--apply"])
    gone(old.path, out)
    gone(fresh.path, out)
  })

  test("움직인 HEAD 가 원격에 없으면 결과가 있어도 남긴다", async () => {
    const { path } = branchVerify("moved-local", 10 * MINUTE)
    recordRound(move(path, "moved-local", false, 5 * MINUTE), MINUTE)
    const out = await runSweep(["--apply"])
    exists(path, out)
    has(out, "로 움직였다")
  })

  test("추적 파일 변경은 만든 지 얼마나 됐든, HEAD 가 움직였든 남기고 산출물은 막지 않는다", async () => {
    const early = branchVerify("dirty-early", 10 * MINUTE)
    recordRound(early.sha, MINUTE)
    const moved = branchVerify("dirty-moved", VERIFY_TTL_MS + HOUR)
    move(moved.path, "dirty-moved", true, VERIFY_TTL_MS + MINUTE)
    const built = branchVerify("built-early", 10 * MINUTE)
    recordRound(built.sha, MINUTE)
    const expired = branchVerify("dirty-expired", VERIFY_TTL_MS + HOUR)
    writeFileSync(join(early.path, "feat-dirty-early0.txt"), "고침")
    writeFileSync(join(moved.path, "next-dirty-moved0.txt"), "고침")
    writeFileSync(join(expired.path, "feat-dirty-expired0.txt"), "고침")
    writeFileSync(join(built.path, "build-output.txt"), "x")
    const out = await runSweep(["--apply"])
    exists(early.path, out)
    exists(moved.path, out)
    has(out, `남김 검증 워크트리 ${early.path} (기록 dirty-early): git 이 추적하는 파일에 변경이 있다`)
    has(out, `남김 검증 워크트리 ${moved.path} (기록 dirty-moved): git 이 추적하는 파일에 변경이 있다`)
    has(
      out,
      `남김 검증 워크트리 ${expired.path} (기록 dirty-expired): git 이 추적하는 파일에 변경이 있다. 다음: 남길 변경은 커밋해 브랜치에 두거나 옮긴다. 남길 것이 없으면 ${removeWord("dirty-expired")} 로 지운다`,
    )
    has(out, `(기록 dirty-moved): git 이 추적하는 파일에 변경이 있다. 다음: 남길 변경은 커밋해 브랜치에 두거나 옮긴다. 남길 것이 없으면 변경을 되돌린 뒤 ${removeWord("dirty-moved")} 로 지운다`)
    gone(built.path, out)
    exists(expired.path, out)
  })

  test("일찍 지울 검증 워크트리의 추적 변경을 읽지 못하면 변경이 있다고 하지 않고 오류 첫 줄과 함께 남긴다", async () => {
    const { path, sha } = branchVerify("unread-early", 10 * MINUTE)
    recordRound(sha, MINUTE)
    const run = fx.git.run.bind(fx.git)
    fx.git.run = (args, call) =>
      args[0] === "-C" && args[1] === path && args.includes("status") ? { code: 128, stdout: "", stderr: "fatal: index file corrupt\nwarning: 둘째 줄\n", timedOut: false } : run(args, call)
    const out = await runSweep(["--apply"])
    exists(path, out)
    has(
      out,
      `남김 검증 워크트리 ${path} (기록 unread-early): git 이 추적하는 파일의 변경을 읽지 못했다 (fatal: index file corrupt). 다음: git 이 낸 오류를 고친 뒤 다시 실행한다. 변경이 있는 것으로 보고 커밋하거나 버리지 않는다`,
    )
    lacks(out, "git 이 추적하는 파일에 변경이 있다")
    lacks(out, "Orca 와 GitHub 조회가 되는지 확인")
    lacks(out, "둘째 줄")
  })

  test("6시간이 지났고 HEAD 가 그대로여도 추적 변경을 읽지 못하면 남긴다", async () => {
    const path = verifyWorktree("unread-expired", VERIFY_TTL_MS + HOUR)
    const run = fx.git.run.bind(fx.git)
    fx.git.run = (args, call) => (args[0] === "-C" && args[1] === path && args.includes("status") ? { code: 128, stdout: "", stderr: "fatal: index file corrupt\n", timedOut: false } : run(args, call))
    const out = await runSweep(["--apply"])
    exists(path, out)
    has(out, "git 이 추적하는 파일의 변경을 읽지 못했다 (fatal: index file corrupt)")
  })

  test("지우다 끊겨 파일이 일부 없어진 워크트리는 남기고 직접 지우는 명령을 알린다", async () => {
    const { path } = branchVerify("cut-remove", VERIFY_TTL_MS + HOUR)
    rmSync(join(path, "feat-cut-remove0.txt"))
    const out = await runSweep(["--apply"])
    exists(path, out)
    has(out, `남길 것이 없으면 ${removeWord("cut-remove")} 로 지운다`)
  })

  test("결과가 있어도 그 경로를 쓰는 프로세스가 있으면 남긴다", async () => {
    const { path, sha } = branchVerify("busy", 10 * MINUTE)
    recordRound(sha, MINUTE)
    fx.held = [path]
    const out = await runSweep(["--apply"])
    exists(path, out)
    has(out, "그 경로를 쓰는 프로세스 1 개")
  })

  test("같은 커밋의 워크트리가 둘이면 한쪽 결과로 지우지 않고, 6시간이 지나면 지운다", async () => {
    const one = branchVerify("twin", 10 * MINUTE)
    const paths = [one.path]
    for (const [name, age] of [
      ["twin-b", 10 * MINUTE],
      ["twin-old", VERIFY_TTL_MS + HOUR],
    ] as const) {
      const path = verifyPath(fx.repo, name)
      git("-C", fx.repo, "worktree", "add", "-q", "--detach", path, one.sha)
      writeVerifyRecord(fx.repo, { name, path, sha: one.sha, at: new Date(Date.now() - age).toISOString(), session: null })
      headLog.set(path, [[one.sha, age]])
      paths.push(path)
    }
    recordRound(one.sha, MINUTE)
    const out = await runSweep(["--apply"])
    exists(paths[0], out)
    exists(paths[1], out)
    gone(paths[2], out)
    has(out, "HEAD 가 다른 워크트리와 겹친 적이 있어")
  })

  for (const steps of [["request"], ["request", "assign"]] as Step[][]) {
    test(`결과 뒤에 같은 브랜치의 재검증이 ${steps.length === 1 ? "대기" : "진행"} 중이면 그 결과로 지우지 않는다`, async () => {
      const { path, sha } = branchVerify("again", 10 * MINUTE)
      recordRound(sha, 2 * MINUTE)
      // PR 번호가 나중에 채워진 기록이 섞여도 같은 브랜치의 검증이다
      recordRound(sha, MINUTE, { steps, pr: 7 })
      const out = await runSweep(["--apply"])
      exists(path, out)
      has(out, "그 브랜치에 끝나지 않은 검증이 있다")
    })
  }

  test("다른 브랜치의 검증이 진행 중인 것은 막지 않는다", async () => {
    const { path, sha } = branchVerify("other", 10 * MINUTE)
    recordRound(sha, MINUTE)
    recordRound(sha, MINUTE, { steps: ["request", "assign"], branch: "feat/other" })
    gone(path, await runSweep(["--apply"]))
  })

  test("지금보다 늦은 시각의 결과로는 지우지 않는다", async () => {
    const { path, sha } = branchVerify("future", 10 * MINUTE)
    recordRound(sha, -HOUR)
    exists(path, await runSweep(["--apply"]))
  })

  test("6시간과 1시간, 결과 시각은 HEAD 를 마지막으로 옮긴 때부터 잰다", async () => {
    const old = branchVerify("reused", VERIFY_TTL_MS + HOUR)
    // 옮기기 전에 적힌 그 커밋의 결과도 쓰지 않는다
    recordRound(move(old.path, "reused", true, MINUTE), 2 * MINUTE)
    const merged = branchVerify("reused-main", 2 * HOUR)
    const base = git("-C", fx.repo, "rev-parse", "origin/main")
    git("-C", merged.path, "checkout", "-q", "--detach", base)
    headLog.set(merged.path, [[base, MINUTE], ...headLog.get(merged.path)!])
    const out = await runSweep(["--apply"])
    exists(old.path, out)
    exists(merged.path, out)
  })

  test("HEAD 를 옮긴 기록을 읽지 못하거나 지금 HEAD 와 다르면 6시간이 지나도 남긴다", async () => {
    const missing = branchVerify("no-log", VERIFY_TTL_MS + HOUR)
    headLog.delete(missing.path)
    const empty = branchVerify("empty-log", VERIFY_TTL_MS + HOUR)
    headLog.set(empty.path, [])
    const behind = branchVerify("behind-log", VERIFY_TTL_MS + HOUR)
    headLog.set(behind.path, [["0".repeat(39) + "1", VERIFY_TTL_MS + HOUR]])
    const out = await runSweep(["--apply"])
    for (const { path } of [missing, empty, behind]) {
      exists(path, out)
      has(out, `남김 검증 워크트리 ${path}`)
    }
    has(out, "HEAD 를 옮긴 기록(reflog)을 읽지 못했다")
  })

  test("워크트리에서 만든 커밋이 어느 브랜치에도 없으면 원격 커밋으로 옮겼어도 남긴다", async () => {
    const early = branchVerify("stray", 10 * MINUTE)
    const lost = strayCommit(early.path, 6 * MINUTE)
    recordRound(move(early.path, "stray", true, 5 * MINUTE), MINUTE)
    const old = branchVerify("stray-old", VERIFY_TTL_MS + HOUR)
    strayCommit(old.path, VERIFY_TTL_MS + MINUTE)
    // 브랜치를 만들어 둔 커밋은 워크트리를 지워도 남는다
    const kept = branchVerify("stray-kept", VERIFY_TTL_MS + HOUR)
    git("-C", fx.repo, "branch", "keep-stray", strayCommit(kept.path, VERIFY_TTL_MS + MINUTE))
    const out = await runSweep(["--apply"])
    exists(early.path, out)
    has(out, `HEAD 가 거쳐 간 커밋 ${lost} 이 어느 브랜치에도 없다`)
    exists(old.path, out)
    gone(kept.path, out)
  })

  test("처음 만든 커밋이 강제 푸시로 어느 브랜치에도 없어도 새 커밋의 결과나 6시간으로 지운다", async () => {
    const early = branchVerify("orphan", 10 * MINUTE)
    const old = branchVerify("orphan-old", VERIFY_TTL_MS + HOUR)
    recordRound(move(early.path, "orphan", true, 5 * MINUTE), MINUTE)
    move(old.path, "orphan-old", true, VERIFY_TTL_MS + MINUTE)
    for (const name of ["orphan", "orphan-old"]) {
      git("-C", fx.repo, "worktree", "remove", "--force", join(fx.wts, `feat-${name}`))
      git("-C", fx.repo, "push", "-q", "origin", "--delete", `feat-${name}`)
      git("-C", fx.repo, "branch", "-D", `feat-${name}`)
    }
    const out = await runSweep(["--apply"])
    gone(early.path, out)
    gone(old.path, out)
  })

  // 같은 커밋의 검증 워크트리를 하나 더 만든다
  function twin(name: string, sha: string, ageMs: number): string {
    const path = verifyPath(fx.repo, name)
    git("-C", fx.repo, "worktree", "add", "-q", "--detach", path, sha)
    writeVerifyRecord(fx.repo, { name, path, sha, at: new Date(Date.now() - ageMs).toISOString(), session: null })
    headLog.set(path, [[sha, ageMs]])
    return path
  }

  test("겹친 워크트리를 정리가 먼저 지워도 남은 쪽은 앞서 적힌 결과로 지우지 않는다", async () => {
    const { path, sha } = branchVerify("pair", 10 * MINUTE)
    const old = twin("pair-old", sha, VERIFY_TTL_MS + HOUR)
    recordRound(sha, MINUTE)
    gone(old, await runSweep(["--apply"]))
    assert.deepEqual(readVerifyRecord(fx.repo, "pair")?.shared, [sha])
    const out = await runSweep(["--apply"])
    exists(path, out)
    has(out, "HEAD 가 다른 워크트리와 겹친 적이 있어")
  })

  test("겹친 상대가 명령 밖에서 지워져 기록만 남았어도 남은 쪽을 지우지 않는다", async () => {
    const { path, sha } = branchVerify("left", 10 * MINUTE)
    git("-C", fx.repo, "worktree", "remove", "--force", twin("left-gone", sha, 10 * MINUTE))
    recordRound(sha, MINUTE)
    for (let i = 0; i < 2; i++) exists(path, await runSweep(["--apply"]))
    assert.equal(readVerifyRecord(fx.repo, "left-gone"), null)
  })

  test("상대가 같은 커밋을 거쳐 다른 커밋으로 옮겨 갔어도 겹친 것으로 본다", async () => {
    const { path, sha } = branchVerify("passed", 10 * MINUTE)
    const other = branchVerify("passer", 10 * MINUTE)
    headLog.set(other.path, [[other.sha, 3 * MINUTE], [sha, 5 * MINUTE], ...headLog.get(other.path)!])
    recordRound(sha, 4 * MINUTE)
    exists(path, await runSweep(["--apply"]))
  })

  test("겹쳤던 커밋에서 새 커밋으로 옮긴 뒤 적힌 결과로는 지운다", async () => {
    const { path, sha } = branchVerify("moved-on", 10 * MINUTE)
    writeVerifyRecord(fx.repo, { ...readVerifyRecord(fx.repo, "moved-on")!, shared: [sha] })
    recordRound(move(path, "moved-on", true, 5 * MINUTE), MINUTE)
    gone(path, await runSweep(["--apply"]))
  })

  test("겹친 것을 적지 못하면 6시간이 지난 쪽도 지우지 않고, dry-run 은 적지 않는다", async () => {
    const { path, sha } = branchVerify("readonly", 10 * MINUTE)
    const old = twin("readonly-old", sha, VERIFY_TTL_MS + HOUR)
    await runSweep()
    assert.deepEqual(readVerifyRecord(fx.repo, "readonly")?.shared, [])
    // 원자적 쓰기의 임시 파일 자리를 폴더로 막아 기록을 쓰지 못하게 한다
    stateFile(fx.repo, "verify-worktrees", "readonly.json").write((file) => mkdirSync(`${file}.${process.pid}.tmp`))
    const out = await runSweep(["--apply"])
    exists(path, out)
    exists(old, out)
    has(out, "생성 기록에 적지 못했다")
  })

  test("안쪽에 다른 워크트리가 있으면 남긴다", async () => {
    const { path } = branchVerify("outer", VERIFY_TTL_MS + HOUR)
    const inner = join(path, "nested", "inner")
    git("-C", fx.repo, "worktree", "add", "-q", "--detach", inner, "origin/main")
    const out = await runSweep(["--apply"])
    exists(inner, out)
    has(out, "안에 다른 워크트리가 있다")
  })
})

describe("기록 없는 옛 검증 워크트리", () => {
  test("다른 임시 워크트리처럼 남기고 지울지는 --orphans 의 판정에 맡긴다", async () => {
    const path = verifyWorktree("legacy", null)
    const out = await runSweep(["--apply"])
    exists(path, out)
    has(out, `건너뜀 ${path}: 브랜치가 없다(detached)`)
  })
})

describe("워크트리 자리에 남은 폴더", () => {
  // 워크트리를 지운 뒤 같은 자리에 산출물이 다시 써진 폴더를 만든다. files 는 폴더 안 상대 경로다
  function residue(name: string, files: string[]): string {
    const path = join(fx.repo, "worktrees", "repo", name)
    for (const file of files) {
      mkdirSync(join(path, file, ".."), { recursive: true })
      writeFileSync(join(path, file), "x")
    }
    return path
  }

  test("git 워크트리도 기록도 아닌 폴더에 .gradle 과 build 만 있으면 휴지통으로 옮기고 짧은 출력에 REMOVED 로 낸다", async () => {
    const path = residue("verify-memory-pr1a", ["backend/.gradle/8.5/file.lock", "backend/build/test-browser-profiles-1/Default/x", ".DS_Store"])
    const trash = join(fx.tmp, "trash")
    const out = await runSweepFull(["--apply", "--trash", trash])
    gone(path, out.stdout)
    has(out.stdout, `남은 폴더 옮김 ${path} -> `)
    assert.deepEqual(readdirSync(join(trash, "worktree-residue")), ["verify-memory-pr1a"], "휴지통의 worktree-residue 아래로 옮겨야 한다")
  })

  test("띄우기 기록을 읽지 못하면 폴더를 옮기지 않는다", async () => {
    const path = residue("verify-unread", ["build/x"])
    inWorld(() => recordLaunch(fx.repo, { dispatch: "ctx_v", terminal: null, worktree: path, run: null, spec: null }))
    const file = breakLaunch("ctx_v")
    const out = await runSweep(["--apply"])
    exists(path, out)
    has(out, file)
  })

  test("dry-run 은 옮길 것만 내고 폴더를 남긴다", async () => {
    const path = residue("verify-login-tab", ["backend/.gradle/x"])
    const out = await runSweep()
    exists(path, out)
    has(out, `남은 폴더를 휴지통으로 옮길 것 ${path}`)
  })

  test("빌드 산출물 밖의 파일이 있으면 지우지 않고 남은 폴더로 알린다", async () => {
    const path = residue("old-work", ["node_modules/a/index.js", "notes.md"])
    const out = await runSweep(["--apply"])
    exists(path, out)
    has(out, `남김 ${path}: 워크트리 자리에 남은 폴더다. 빌드 산출물`)
  })

  test("그 폴더를 작업 폴더로 쓰는 프로세스가 있으면 산출물만 있어도 남긴다", async () => {
    const path = residue("held-residue", ["build/x"])
    fx.held = [path]
    const out = await runSweep(["--apply"])
    exists(path, out)
    has(out, `남김 ${path}: 워크트리 자리에 남은 폴더다. 그 경로를 쓰는 프로세스 1 개`)
  })

  test("어느 Run 이든 살아 있는 dispatch 가 그 경로를 쓰면 산출물만 있어도 남긴다", async () => {
    const path = residue("live-residue", ["build/x"])
    fx.allWorkers = [{ dispatchId: "ctx_live", dispatchStatus: "dispatched", workerState: "running", resource: { worktreeId: `repo::${path}` } }]
    const out = await runSweep(["--apply"])
    exists(path, out)
    has(out, `남김 ${path}: 워크트리 자리에 남은 폴더다. 살아 있는 dispatch 가 경로를 쓴다 (ctx_live)`)
  })

  test("그 폴더에 Orca 터미널이 있거나 worker 띄우기를 기다리면 산출물만 있어도 남긴다", async () => {
    const path = residue("waited-residue", ["build/x"])
    fx.terminals = [{ handle: "term_r", worktreePath: path }]
    const open = await runSweep(["--apply"])
    exists(path, open)
    has(open, `남김 ${path}: 워크트리 자리에 남은 폴더다. Orca 터미널이 있다`)
    lacks(open, "닫으면 다음 실행에서")
    symlinkSync(dirname(path), join(fx.tmp, "alias"))
    fx.terminals = [{ handle: "term_r", worktreePath: join(fx.tmp, "alias", basename(path)) }]
    has(await runSweep(["--apply"]), `남김 ${path}: 워크트리 자리에 남은 폴더다. Orca 터미널이 있다. 다음: 쓰지 않는 터미널이면 닫는다. 닫으면 다음 실행에서 다시 보고 치운다`)
    fx.terminals = []
    const waits = join(fx.repo, ".orch", "queue", "launch-wait.json")
    mkdirSync(dirname(waits), { recursive: true })
    writeFileSync(waits, JSON.stringify([{ id: "wait-1", command: "resume", spec: null, args: [], cwd: fx.repo, worktree: path, registeredAt: Date.now() }]))
    const queued = await runSweep(["--apply"])
    exists(path, queued)
    has(queued, `남김 ${path}: 워크트리 자리에 남은 폴더다. worker 띄우기 대기 중 (wait-1)`)
    writeFileSync(waits, "[")
    const unread = await runSweep(["--apply"])
    exists(path, unread)
    has(unread, `남김 ${path}: 워크트리 자리에 남은 폴더다. 띄우기 대기 목록 조회 실패`)
  })

  test("그 자리에 띄운 worker 의 지시서가 살아 있거나 끝났는지 모르면 산출물만 있어도 남긴다", async () => {
    const path = residue("launched-residue", ["build/x"])
    const spec = join(fx.repo, ".orch", "specs", "spec-launched.md")
    mkdirSync(dirname(spec), { recursive: true })
    writeFileSync(spec, "# 작업\n")
    const kept = async (reason: string) => {
      const out = await runSweep(["--apply"])
      exists(path, out)
      has(out, `남김 ${path}: 워크트리 자리에 남은 폴더다. ${reason}`)
    }
    recordLaunch(fx.repo, { dispatch: "ctx_r", terminal: null, worktree: path, run: null, spec })
    fx.tasks = [{ id: "task_r", status: "running", spec: `지시서 ${spec} 를 읽는다` }]
    await kept("그 경로의 지시서를 살아 있는 dispatch 가 쓴다")
    fx.tasksFail = true
    await kept("살아 있는 지시서 목록을 읽지 못했다")
    fx.tasksFail = false
    fx.tasks = []
    recordLaunch(fx.repo, { dispatch: "ctx_old", terminal: null, worktree: path, run: null })
    await kept("지시서 없는 띄우기 기록이 있어 살아 있는 dispatch 인지 모른다")
  })

  test("git 등록이 사라졌어도 .git 이 남은 폴더는 남은 폴더로 보지 않고 검증 기록도 지우지 않는다", async () => {
    const plain = residue("own-git", ["build/x"])
    const recorded = cutOff("own-git-record", ["build/x"])
    for (const path of [plain, recorded]) writeFileSync(join(path, ".git"), "gitdir: elsewhere\n")
    const out = await runSweep(["--apply"])
    exists(plain, out)
    exists(recorded, out)
    lacks(out, "워크트리 자리에 남은 폴더")
    lacks(out, "남은 폴더 옮김")
    assert.ok(readVerifyRecord(fx.repo, "own-git-record"), out)
  })

  // 검증 워크트리를 지우다 끊겨 .git 만 사라진 폴더. 실제 git 은 이런 등록을 worktree prune 으로 지운다. 기록은 남아 있다
  function cutOff(name: string, files: string[]): string {
    const path = verifyWorktree(name, VERIFY_TTL_MS + HOUR)
    git("-C", fx.repo, "worktree", "remove", "--force", path)
    residue(`verify-${name}`, files)
    assert.ok(readVerifyRecord(fx.repo, name))
    return path
  }

  test("fetch 가 실패하면 HEAD 를 옮긴 커밋이 옛 원격 브랜치에만 있는 검증 워크트리를 남긴다", async () => {
    const path = verifyWorktree("unfetched", VERIFY_TTL_MS + HOUR)
    const next = git("-C", worktree("next-unfetched"), "rev-parse", "HEAD")
    git("-C", path, "checkout", "-q", "--detach", next)
    headLog.set(path, [[next, VERIFY_TTL_MS + HOUR / 2], ...headLog.get(path)!])
    const run = fx.git.run
    fx.git.run = (args, call) => (args.includes("fetch") ? { code: 128, stdout: "", stderr: "fatal: unable to access\n", timedOut: false } : run(args, call))
    exists(path, await runSweep(["--apply"]))
    fx.git.run = run
    gone(path, await runSweep(["--apply"]))
  })

  test("HEAD 를 옮긴 뒤 rebase 가 멈춘 검증 워크트리는 6시간이 지나도 남긴다", async () => {
    const path = verifyWorktree("rebasing", VERIFY_TTL_MS + HOUR)
    const next = git("-C", worktree("next-rebasing"), "rev-parse", "HEAD")
    git("-C", path, "checkout", "-q", "--detach", next)
    headLog.set(path, [[next, VERIFY_TTL_MS + HOUR / 2], ...headLog.get(path)!])
    const autostash = join(fx.repo, ".git/worktrees", basename(path), "rebase-merge/autostash")
    mkdirSync(dirname(autostash), { recursive: true })
    writeFileSync(autostash, "1".repeat(40))
    const out = await runSweep(["--apply"])
    exists(path, out)
    has(out, "진행 중인 rebase")
  })

  test("안쪽 워크트리의 폴더가 없어지고 잠긴 등록만 남았으면 검증 워크트리를 막지 않는다", async () => {
    const path = verifyWorktree("locked-inner", VERIFY_TTL_MS + HOUR)
    // 실제 git 의 worktree prune 은 잠긴 등록을 남긴다. 메모리 git 은 폴더가 없으면 지우므로 목록에 끼워 넣는다
    const entry = `worktree ${join(path, "in/agent")}\nHEAD ${"a".repeat(40)}\nbranch refs/heads/inner\nlocked claude agent\n\n`
    const run = fx.git.run.bind(fx.git)
    fx.git.run = (args, call) => {
      const done = run(args, call)
      return args.join(" ").endsWith("worktree list --porcelain") ? { ...done, stdout: `${done.stdout.trimEnd()}\n\n${entry}` } : done
    }
    gone(path, await runSweep(["--apply"]))
  })

  test("검증 워크트리를 지우다 끊겨 기록과 폴더만 남았으면 기록을 지우고 폴더를 남은 폴더로 정리한다", async () => {
    const built = cutOff("cut-built", ["node_modules/a/index.js"])
    const files = cutOff("cut-files", ["src/a.ts"])
    const dry = await runSweep()
    has(dry, "검증 워크트리 기록을 지울 것 cut-built")
    exists(built, dry)
    const out = await runSweep(["--apply"])
    assert.equal(readVerifyRecord(fx.repo, "cut-built"), null, out)
    gone(built, out)
    has(out, `남은 폴더 옮김 ${built} -> `)
    exists(join(files, "src/a.ts"), out)
    has(out, `남김 ${files}: 워크트리 자리에 남은 폴더다. 빌드 산출물`)
  })

  test("git 워크트리와 검증 기록이 가리키는 폴더는 남은 폴더로 보지 않는다", async () => {
    const wt = join(fx.repo, "worktrees", "repo", "tmp-check")
    git("-C", fx.repo, "worktree", "add", "-q", "--detach", wt, "origin/main")
    const fresh = verifyWorktree("fresh-residue", HOUR / 2)
    // 바깥 폴더에는 빌드 산출물 폴더뿐이지만 그 안에 git 워크트리가 있다
    const inner = join(fx.repo, "worktrees", "repo", "outer", "build", "inner")
    git("-C", fx.repo, "worktree", "add", "-q", "--detach", inner, "origin/main")
    const out = await runSweep(["--apply"])
    exists(wt, out)
    exists(inner, out)
    exists(fresh, out)
    lacks(out, "워크트리 자리에 남은 폴더")
    lacks(out, "남은 폴더 옮김")
  })
})
