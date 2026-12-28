// cleanup-sweep.ts 테스트 가운데 user_takeover 터미널, 정리 이벤트, 원격 브랜치, CLOSED PR, 옛 경로을 본다.
// 가짜 실행 파일, 상태와 공통 도우미는 fixtures/cleanup-sweep.ts 가 소유한다.

import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { beforeEach, describe, test } from "node:test"
import {
  branches,
  calls,
  exists,
  fx,
  git,
  gone,
  handedOver,
  has,
  hook,
  idleShell,
  inWorld,
  lacks,
  mergedWorkerWithTerminal,
  remoteBranches,
  runSweep,
  runSweepFull,
  squashMerge,
  worktree,
  type Row,
} from "../../tests/fixtures/cleanup-sweep.ts"
import { withOrphanLock } from "../lib/cleanup/orphan-record.ts"
import { tagFirst } from "../../tests/helpers/tag-first-git.ts"

type TakeOver = { row?: Row; entry?: Row; child?: boolean; otherRun?: boolean; command?: string }

function takenOver(name: string, opts: TakeOver = {}): string {
  const path = worktree(name)
  squashMerge(name, path)
  const resource = {
    worktreeId: `x::${path}`,
    terminalHandle: "term_t",
    releaseState: "retained",
    ownershipState: "user_owned",
    retainedReason: "user_takeover",
    ...(opts.row?.resource as Row | undefined),
  }
  const worker: Row = {
    runId: "run_x",
    dispatchId: "ctx_t",
    dispatchStatus: "completed",
    workerState: "succeeded",
    agentTerminalHandle: "term_t",
    ...opts.row,
    resource,
  }
  fx.terminals = [{ handle: "term_t", worktreePath: path, ...opts.entry }]
  fx.processes = idleShell(path, "term_t", opts.child).processes
  if (opts.command) for (const row of Object.values(fx.processes)) row.command = opts.command
  fx.allWorkers = [worker]
  fx.workers = opts.otherRun ? [] : [worker]
  return path
}

describe("끝난 dispatch 의 user_takeover 터미널 (--close-own-taken-over)", () => {
  test("옵션을 주면 끝난 dispatch 의 넘겨받은 터미널을 닫고 정리한다", async () => {
    const path = takenOver("feat-t1")
    const out = await runSweep(["--run", "run_x", "--close-own-taken-over", "--apply"])
    gone(path, out)
    assert.ok(!branches().has("feat-t1"))
    has(calls(), "orca terminal close --terminal term_t")
    has(calls(), "orca orchestration worker-release --dispatch ctx_t")
  })

  test("옵션이 없으면 남긴다", async () => {
    const path = takenOver("feat-t2")
    const out = await runSweep(["--run", "run_x", "--apply"])
    exists(path, out)
    has(out, "남김: 사용자 보유 터미널")
    lacks(calls(), "terminal close")
  })

  test("--run 없이 주면 사용법 오류다", async () => {
    const path = takenOver("feat-t3")
    await runSweep(["--close-own-taken-over", "--apply"], { code: 2 })
    assert.ok(existsSync(path))
    lacks(calls(), "terminal close")
  })

  const cases: Record<string, TakeOver> = {
    "other-run": { otherRun: true },
    running: { row: { dispatchStatus: "dispatched", workerState: "ready" } },
    failed: { row: { dispatchStatus: "failed", workerState: "failed", projection: { stage: { detail: "settled" } } } },
    "other-reason": { row: { resource: { retainedReason: "external_terminal" } } },
    agent: { entry: { agentIdentity: "claude" } },
    child: { child: true },
    script: { command: "zsh build.sh" },
    "not-a-shell": { command: "-python" },
  }
  for (const [label, opts] of Object.entries(cases)) {
    test(`조건 하나가 어긋나면 남긴다: ${label}`, async () => {
      const path = takenOver(`feat-t4-${label}`, opts)
      const out = await runSweep(["--run", "run_x", "--close-own-taken-over", "--apply"])
      exists(path, out)
      lacks(calls(), "terminal close")
    })
  }

  test("dry-run 은 넘겨받은 터미널을 닫지 않는다", async () => {
    const path = takenOver("feat-t5")
    const out = await runSweep(["--run", "run_x", "--close-own-taken-over"])
    exists(path, out)
    has(out, "터미널을 닫을 것 term_t")
    lacks(calls(), "terminal close")
  })
})

function hookInputs(event: string): Record<string, unknown>[] {
  if (!existsSync(fx.hookLog)) return []
  return readFileSync(fx.hookLog, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((input) => input.event === event)
}

describe("before-cleanup 과 after-cleanup 이벤트", () => {
  test("before-cleanup 이 거부하면 워크트리와 터미널을 남긴다", async () => {
    const path = mergedWorkerWithTerminal("hook-reject", "succeeded", "completed")
    hook("before-cleanup", 10, "저장소가 남긴다")
    const out = await runSweep(["--run", "run_x", "--apply"])
    exists(path, out)
    has(out, "HOOK-REJECT before-cleanup 저장소가 남긴다")
    has(out, `남김 ${path}: 저장소 핸들러 거부`)
    lacks(out, `removed ${path}`)
    lacks(calls(), "terminal close")
    lacks(calls(), "worker-release")
    assert.ok(branches().has("hook-reject"))
    const st = JSON.parse(readFileSync(join(fx.tmp, "state.json"), "utf8")) as { terminals: Row[] }
    assert.deepEqual(
      st.terminals.map((t) => t.handle),
      ["term_s"],
    )
  })

  test("before-cleanup 이 실패하면 HOOK-FAIL 과 같은 남김 줄로 남긴다", async () => {
    const path = mergedWorkerWithTerminal("hook-fail", "succeeded", "completed")
    hook("before-cleanup", 1)
    const out = await runSweep(["--run", "run_x", "--apply"])
    exists(path, out)
    has(out, "HOOK-FAIL before-cleanup 1")
    has(out, `남김 ${path}: 저장소 핸들러 거부`)
    lacks(calls(), "terminal close")
  })

  test("before-cleanup 은 지운 워크트리의 경로, 브랜치, PR, worker 를 받는다", async () => {
    const path = mergedWorkerWithTerminal("hook-pass", "succeeded", "completed")
    const head = (fx.prs["hook-pass"] as string[])[1]
    hook("before-cleanup", 0)
    const out = await runSweep(["--run", "run_x", "--apply"])
    gone(path, out)
    const inputs = hookInputs("before-cleanup")
    assert.equal(inputs.length, 1, JSON.stringify(inputs))
    const input = inputs[0]
    assert.equal(input.worktree, path)
    assert.equal(input.branch, "hook-pass")
    assert.equal(input.run, "run_x")
    assert.equal(input.base, "main")
    const pr = input.pr as Record<string, unknown>
    assert.equal(pr.number, 1)
    assert.equal(pr.head, head)
    assert.equal(pr.branch, "hook-pass")
    const worker = input.worker as Record<string, unknown>
    assert.equal(worker.dispatch, "ctx_s")
    assert.equal(worker.terminal, "term_s")
    assert.equal(worker.worktree, path)
  })

  test("after-cleanup 은 지운 워크트리와 남긴 워크트리를 받는다", async () => {
    const removed = worktree("after-gone")
    squashMerge("after-gone", removed)
    const kept = worktree("after-dirty")
    squashMerge("after-dirty", kept)
    writeFileSync(join(kept, "new.txt"), "x")
    hook("after-cleanup", 0)
    const out = await runSweep(["--apply"])
    gone(removed, out)
    exists(kept, out)
    const inputs = hookInputs("after-cleanup")
    assert.equal(inputs.length, 1, JSON.stringify(inputs))
    assert.deepEqual(inputs[0].removed, [removed])
    assert.deepEqual(inputs[0].skipped, [{ path: kept, reason: "커밋 안 된 변경" }])
  })

  test("워크트리가 없는 저장소의 after-cleanup 은 빈 목록을 받는다", async () => {
    hook("after-cleanup", 0)
    await runSweep(["--apply"])
    const inputs = hookInputs("after-cleanup")
    assert.equal(inputs.length, 1, JSON.stringify(inputs))
    assert.deepEqual(inputs[0].removed, [])
    assert.deepEqual(inputs[0].skipped, [])
  })

  // 이벤트는 정리 한 번에 하나다. 주인 없는 것의 잠금을 얻었는지와 상관없다
  test("다른 정리가 주인 없는 것의 잠금을 쥐고 있어도 after-cleanup 을 빈 목록으로 한 번 낸다", async () => {
    hook("after-cleanup", 0)
    const out = await inWorld(() => withOrphanLock(fx.repo, () => runSweep(["--orphans", "--apply"])))
    has(out!.value, "주인 없음 건너뜀: 다른 실행이 판정하고 있다")
    assert.deepEqual(
      hookInputs("after-cleanup").map(({ removed, skipped }) => [removed, skipped]),
      [[[], []]],
    )
  })

  test("after-cleanup 이 실패해도 종료 코드는 0 이다", async () => {
    const path = worktree("after-fail")
    squashMerge("after-fail", path)
    hook("after-cleanup", 1)
    const out = await runSweep(["--apply"])
    gone(path, out)
    has(out, "HOOK-FAIL after-cleanup 1")
  })

  test("--apply 가 없으면 두 핸들러 모두 부르지 않는다", async () => {
    const path = worktree("hook-dry")
    squashMerge("hook-dry", path)
    hook("before-cleanup", 0)
    hook("after-cleanup", 0)
    const out = await runSweep()
    has(out, `정리 ${path}`)
    exists(path, out)
    assert.deepEqual(hookInputs("before-cleanup"), [])
    assert.deepEqual(hookInputs("after-cleanup"), [])
    assert.equal(existsSync(fx.hookLog), false, "핸들러가 입력을 남겼다")
  })
})

// origin 에만 있는 브랜치를 만든다. 로컬 브랜치는 두지 않는다. 끝 커밋을 돌려준다.
function remoteOnly(name: string, parent = "origin/main"): string {
  const tree = git("-C", fx.repo, "rev-parse", `${parent}^{tree}`)
  const oid = git("-C", fx.repo, "commit-tree", tree, "-p", parent, "-m", name)
  git("-C", fx.repo, "push", "-q", "origin", `${oid}:refs/heads/${name}`)
  return oid
}

function closedPr(name: string, oid: string, state: "MERGED" | "CLOSED", opts: { number?: number; author?: string; cross?: boolean } = {}): void {
  fx.closedPrs.push({
    number: opts.number ?? 1,
    state,
    headRefName: name,
    headRefOid: oid,
    baseRefName: "main",
    body: "",
    isCrossRepository: opts.cross ?? false,
    mergedAt: state === "MERGED" ? "2026-10-01T00:00:00Z" : null,
    author: opts.author ?? "me",
  })
}

function authorsConfig(authors: string[]): void {
  mkdirSync(join(fx.repo, ".orch"), { recursive: true })
  writeFileSync(join(fx.repo, ".orch/config.json"), JSON.stringify({ pipeline: { authors } }))
}

describe("원격 브랜치 정리 (--remote-branches)", () => {
  beforeEach(() => {
    fx.ghUser = "me"
  })

  test("로컬 브랜치가 없는 MERGED 인 내 PR 의 원격 브랜치를 지운다", async () => {
    closedPr("feat-m", remoteOnly("feat-m"), "MERGED", { number: 7 })
    // 원격에 없는 이름은 줄을 내지 않는다
    closedPr("feat-already-gone", "1".repeat(40), "MERGED", { number: 8 })
    const out = await runSweep(["--remote-branches", "--apply"])
    has(out, "원격 브랜치 삭제 feat-m (#7 MERGED)")
    assert.ok(!remoteBranches().has("feat-m"), out)
    assert.ok(remoteBranches().has("main"), out)
    lacks(out, "feat-already-gone")
  })

  test("CLOSED 이고 head 커밋이 base 에 들어 있으면(다른 PR 에 합쳐 닫혔다) 지운다", async () => {
    const oid = remoteOnly("feat-folded")
    git("-C", fx.repo, "push", "-q", "origin", `${oid}:refs/heads/main`)
    closedPr("feat-folded", oid, "CLOSED", { number: 3 })
    const out = await runSweep(["--remote-branches", "--apply"])
    has(out, "원격 브랜치 삭제 feat-folded (#3 CLOSED)")
    assert.ok(!remoteBranches().has("feat-folded"), out)
  })

  test("CLOSED 이고 head 커밋이 기준에 없어도 PR 에 같은 끝 커밋이 남아 있으면 지운다", async () => {
    closedPr("feat-dropped", remoteOnly("feat-dropped"), "CLOSED")
    const out = await runSweep(["--remote-branches", "--apply"])
    has(out, "원격 브랜치 삭제 feat-dropped (#1 CLOSED)")
    assert.ok(!remoteBranches().has("feat-dropped"), out)
  })

  // 다른 체크아웃에서 브랜치를 만들어 main 에 합치고 push 한다. fx.repo 에는 그 커밋이 없고, 정리의 첫 전체 fetch 는 실패한다.
  // blocked 는 함께 실패시킬 fetch 의 마지막 인자다
  function foldedElsewhere(name: string, blocked?: string): { dev: string; oid: string } {
    const dev = join(fx.tmp, "dev")
    git("clone", "-q", git("-C", fx.repo, "remote", "get-url", "origin"), dev)
    git("-C", dev, "push", "-q", "origin", `HEAD:refs/tags/${name}`)
    git("-C", dev, "commit", "-q", "--allow-empty", "-m", name)
    git("-C", dev, "push", "-q", "origin", `HEAD:refs/heads/${name}`)
    git("-C", dev, "push", "-q", "origin", "HEAD:refs/heads/main")
    const run = fx.git.run.bind(fx.git)
    fx.git.run = (args, call) =>
      args.includes("fetch") && (args.includes("--prune") || args.at(-1) === blocked) ? { code: 128, stdout: "", stderr: "fatal: unable to access\n", timedOut: false } : run(args, call)
    return { dev, oid: git("-C", dev, "rev-parse", "HEAD") }
  }

  test("첫 fetch 가 실패했고 이름이 같은 태그가 있어도 닫힌 PR 의 브랜치만 지운다", async (t) => {
    const { oid } = foldedElsewhere("feat-tagged")
    tagFirst(t, fx.git, "feat-tagged")
    closedPr("feat-tagged", oid, "CLOSED", { number: 4 })
    const out = await runSweep(["--remote-branches", "--apply"])
    has(out, "원격 브랜치 삭제 feat-tagged (#4 CLOSED)")
    assert.ok(remoteBranches().has("main"))
    assert.equal(git("-C", fx.repo, "ls-remote", "origin", "refs/tags/feat-tagged").split(/\s+/).at(1), "refs/tags/feat-tagged")
  })

  test("다시 쓴 기준을 받지 못해도 끝 커밋이 같은 닫힌 PR 을 근거로 지운다", async () => {
    const { dev, oid } = foldedElsewhere("feat-stale", "+refs/heads/main:refs/remotes/origin/main")
    // 이 저장소의 origin/main 에는 head 가 들어 있지만, 원격의 main 은 그 커밋을 뺀 채 다시 쓰였다
    const run = fx.git.run
    git("-C", fx.repo, "fetch", "-q", "origin", "refs/heads/main")
    git("-C", dev, "push", "-q", "--force", "origin", "HEAD~1:refs/heads/main")
    fx.git.run = run
    closedPr("feat-stale", oid, "CLOSED", { number: 6 })
    const out = await runSweep(["--remote-branches", "--apply"])
    has(out, "원격 브랜치 삭제 feat-stale (#6 CLOSED)")
    assert.ok(!remoteBranches().has("feat-stale"), out)
  })

  test("다른 작성자의 PR 브랜치는 남기고 그 작성자의 목록을 부르지 않는다", async () => {
    authorsConfig(["me"])
    fx.ghUser = ""
    closedPr("feat-theirs", remoteOnly("feat-theirs"), "MERGED", { author: "other" })
    const out = await runSweep(["--remote-branches", "--apply"])
    assert.ok(remoteBranches().has("feat-theirs"), out)
    has(calls(), '"author":"me"')
    lacks(calls(), '"author":"other"')
    // pipeline.authors 가 있으면 gh 현재 사용자를 읽지 않는다
    lacks(calls(), "repos.currentUser")
  })

  test("열린 PR 의 base 인 브랜치는 남기고 그 PR 의 base 를 바꾸지 않는다", async () => {
    closedPr("feat-stack", remoteOnly("feat-stack"), "MERGED")
    fx.openBases = ["feat-stack"]
    const out = await runSweep(["--remote-branches", "--apply"])
    has(out, "원격 브랜치 남김 feat-stack: 열린 PR 의 base 다")
    assert.ok(remoteBranches().has("feat-stack"), out)
    lacks(calls(), "pr edit")
  })

  test("열린 PR 의 head 인 브랜치는 남긴다", async () => {
    closedPr("feat-reopened", remoteOnly("feat-reopened"), "MERGED")
    fx.openHeads = ["feat-reopened"]
    const out = await runSweep(["--remote-branches", "--apply"])
    has(out, "원격 브랜치 남김 feat-reopened: 열린 PR 의 head 다")
    assert.ok(remoteBranches().has("feat-reopened"), out)
  })

  test("release 브랜치는 남긴다", async () => {
    closedPr("release/x", remoteOnly("release/x"), "MERGED")
    const out = await runSweep(["--remote-branches", "--apply"])
    has(out, "원격 브랜치 남김 release/x: 보호 브랜치다")
    assert.ok(remoteBranches().has("release/x"), out)
  })

  test("fork PR 과 같은 이름의 원격 브랜치는 남긴다", async () => {
    closedPr("feat-fork", remoteOnly("feat-fork"), "MERGED", { cross: true })
    const out = await runSweep(["--remote-branches", "--apply"])
    has(out, "원격 브랜치 남김 feat-fork: fork 의 브랜치다")
    assert.ok(remoteBranches().has("feat-fork"), out)
  })

  test("원격 끝점이 PR head 와 다르면 남긴다", async () => {
    const merged = remoteOnly("feat-moved")
    closedPr("feat-moved", merged, "MERGED")
    // 머지 뒤 같은 이름에 커밋이 더해졌다
    remoteOnly("feat-moved", merged)
    const out = await runSweep(["--remote-branches", "--apply"])
    has(out, "원격 브랜치 남김 feat-moved: 원격 끝점이 PR head 와 다르다")
    assert.ok(remoteBranches().has("feat-moved"), out)
  })

  test("--apply 가 없으면 지울 것만 내고 원격은 그대로다", async () => {
    closedPr("feat-dry", remoteOnly("feat-dry"), "MERGED", { number: 5 })
    const out = await runSweep(["--remote-branches"])
    has(out, "원격 브랜치를 지울 것 feat-dry (#5 MERGED)")
    lacks(out, "원격 브랜치 삭제")
    assert.ok(remoteBranches().has("feat-dry"), out)
  })

  test("열린 PR 목록을 읽지 못하면 아무것도 지우지 않고 2 로 끝난다", async () => {
    closedPr("feat-m2", remoteOnly("feat-m2"), "MERGED")
    fx.ghFailOn = ["--state open --limit 1000"]
    const out = await runSweep(["--remote-branches", "--apply"], { code: 2 })
    has(out, "원격 브랜치 정리 건너뜀")
    assert.ok(remoteBranches().has("feat-m2"), out)
  })

  test("남은 워크트리와 로컬 브랜치가 쓰는 원격 브랜치는 남긴다", async () => {
    // 열린 PR 이 없어 남는 워크트리. 그 브랜치 이름의 옛 PR 이 MERGED 로 닫혀 있다
    const path = worktree("feat-wt")
    closedPr("feat-wt", git("-C", path, "rev-parse", "HEAD"), "MERGED", { number: 11 })
    // 워크트리 없이 원격 브랜치를 upstream 으로 둔 로컬 브랜치
    closedPr("feat-lb", remoteOnly("feat-lb"), "MERGED", { number: 12 })
    git("-C", fx.repo, "fetch", "-q", "origin")
    git("-C", fx.repo, "branch", "-q", "--track", "feat-lb", "origin/feat-lb")
    const out = await runSweep(["--remote-branches", "--apply"])
    exists(path, out)
    has(out, "원격 브랜치 남김 feat-wt: 워크트리가 쓴다")
    has(out, "원격 브랜치 남김 feat-lb: 로컬 브랜치가 쓴다")
    assert.ok(remoteBranches().has("feat-wt"), out)
    assert.ok(remoteBranches().has("feat-lb"), out)
  })

  test("남은 로컬 브랜치를 읽지 못하면 쓰는 브랜치인지 몰라 아무것도 지우지 않고 2 로 끝난다", async () => {
    closedPr("feat-lb", remoteOnly("feat-lb"), "MERGED")
    const run = fx.git.run.bind(fx.git)
    fx.git.run = (args, call) => (args.includes("--format=%(refname:short)%00%(upstream)") ? { code: 128, stdout: "", stderr: "fatal: 읽을 수 없다\n", timedOut: false } : run(args, call))
    const out = await runSweep(["--remote-branches", "--apply"], { code: 2 })
    has(out, "원격 브랜치 정리 건너뜀: 로컬 브랜치를 읽지 못했다")
    assert.ok(remoteBranches().has("feat-lb"), out)
  })

  test("열린 PR 이 limit 만큼 읽히면 목록이 잘렸을 수 있어 건너뛰고 2 로 끝난다", async () => {
    closedPr("feat-many", remoteOnly("feat-many"), "MERGED", { number: 9 })
    fx.openHeads = Array.from({ length: 1000 }, (_, i) => `open-${i}`)
    const out = await runSweep(["--remote-branches", "--apply"], { code: 2 })
    has(out, "원격 브랜치 정리 건너뜀: 열린 PR 이 1000 개 이상이라")
    assert.ok(remoteBranches().has("feat-many"), out)
    // 하나 적으면 다 읽은 목록이다
    fx.openHeads = fx.openHeads.slice(1)
    has(await runSweep(["--remote-branches", "--apply"]), "원격 브랜치 삭제 feat-many (#9 MERGED)")
    assert.ok(!remoteBranches().has("feat-many"))
  })

  test("내 PR 의 작성자를 정하지 못하면 아무것도 지우지 않고 2 로 끝난다", async () => {
    fx.ghUser = ""
    closedPr("feat-m3", remoteOnly("feat-m3"), "MERGED")
    const done = await runSweepFull(["--remote-branches", "--apply"], { code: 2 })
    has(done.stderr, "내 PR 의 작성자를 정하지 못해")
    has(done.stdout, "원격 브랜치 정리 건너뜀")
    assert.ok(remoteBranches().has("feat-m3"), done.stdout)
    lacks(calls(), "--author")
  })

  // 상주 루프가 읽는 이유 목록(lib/cleanup/sweep-failures.ts). 정리가 쓰지 않았으면 null 이다
  function failures(): string[] | null {
    const file = join(fx.env.ORCH_SWEEP_CACHE!, "failures.json")
    return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as string[]) : null
  }
  const LIMITED = "RATE-LIMITED 2026-12-24T15:42:42.659Z graphql: API rate limit already exceeded."

  test("조회 한도로 원격 브랜치 정리를 건너뛰면 지우지 않고 2 로 끝나며 상주 루프에 그 이유만 넘긴다", async () => {
    fx.env.ORCH_SWEEP_CACHE = join(fx.tmp, "tick")
    mkdirSync(fx.env.ORCH_SWEEP_CACHE)
    closedPr("feat-limit", remoteOnly("feat-limit"), "MERGED")
    fx.ghFailOn = ["--state open --limit 1000"]
    fx.ghFailText = LIMITED
    const out = await runSweep(["--remote-branches", "--apply"], { code: 2 })
    has(out, "원격 브랜치 정리 건너뜀")
    assert.ok(remoteBranches().has("feat-limit"), out)
    const [why, ...rest] = failures() ?? []
    assert.match(why, /^원격 브랜치 정리 건너뜀: gh pr list --state open .* 로 끝났다: RATE-LIMITED 2026-12-24T15:42:42\.659Z /)
    assert.deepEqual(rest, [])
    // 한도가 풀리면 다음 정리가 지운다
    fx.ghFailOn = []
    has(await runSweep(["--remote-branches", "--apply"]), "원격 브랜치 삭제 feat-limit")
    assert.deepEqual(failures(), [])
  })

  test("작성자 조회가 한도에 걸리면 그 원인을 이유 하나로 넘기고, 다른 실패는 따로 넘긴다", async () => {
    fx.env.ORCH_SWEEP_CACHE = join(fx.tmp, "tick")
    mkdirSync(fx.env.ORCH_SWEEP_CACHE)
    closedPr("feat-limit2", remoteOnly("feat-limit2"), "MERGED")
    fx.ghFailOn = ["api user"]
    fx.ghFailText = LIMITED
    mkdirSync(join(fx.repo, ".orch"), { recursive: true })
    writeFileSync(join(fx.repo, ".orch/config.json"), JSON.stringify({ docker: { images: "틀린 값" } }))
    const done = await runSweepFull(["--remote-branches", "--apply"], { code: 2 })
    has(done.stderr, LIMITED)
    assert.ok(remoteBranches().has("feat-limit2"), done.stdout)
    const reasons = failures() ?? []
    assert.equal(reasons.length, 2, JSON.stringify(reasons))
    assert.match(reasons[0], /^내 PR 의 작성자를 정하지 못해 .*api user.*RATE-LIMITED /)
    assert.match(reasons[1], /^Docker 정리를 하지 않는다: /)
  })

  test("옵션이 없으면 작성자도 닫힌 PR 도 읽지 않는다", async () => {
    fx.ghUser = ""
    closedPr("feat-m4", remoteOnly("feat-m4"), "MERGED")
    const out = await runSweep(["--apply"])
    assert.ok(remoteBranches().has("feat-m4"), out)
    lacks(calls(), "repos.currentUser")
    lacks(calls(), "--author")
  })
})

// 이 Run 의 끝난 dispatch 와 그 터미널이 path 에 있다.
function finishedWorker(path: string): void {
  fx.workers = [
    {
      dispatchId: "ctx_c",
      workerState: "succeeded",
      dispatchStatus: "completed",
      agentTerminalHandle: "term_c",
      resource: { worktreeId: `x::${path}`, terminalHandle: "term_c" },
    },
  ]
  fx.terminals = [{ handle: "term_c", worktreePath: path }]
}

// 머지 없이 CLOSED 가 된 PR 의 워크트리. upstream 을 지우지 않으면 원격 브랜치가 남는다.
function closedWorktree(name: string, opts: { author?: string; dropUpstream?: boolean; intoBase?: boolean } = {}): string {
  const path = worktree(name)
  const head = git("-C", path, "rev-parse", "HEAD")
  if (opts.intoBase) git("-C", fx.repo, "push", "-q", "origin", `${head}:refs/heads/main`)
  if (opts.dropUpstream || opts.intoBase) git("-C", fx.repo, "push", "-q", "origin", "--delete", name)
  fx.prs[name] = ["CLOSED", head]
  fx.prAuthors[name] = opts.author ?? "me"
  finishedWorker(path)
  return path
}

describe("머지 없이 CLOSED 가 된 PR 의 터미널", () => {
  beforeEach(() => {
    fx.ghUser = "me"
  })

  test("내 PR 의 끝난 dispatch 터미널을 닫고 반납하되 원격에 없는 커밋이 있는 워크트리는 남긴다", async () => {
    const path = closedWorktree("closed-a", { dropUpstream: true })
    fx.terminals.push({ handle: "term_user_shell", worktreePath: path })
    const out = await runSweep(["--run", "run_x", "--apply"])
    exists(path, out)
    has(out, `남김 ${path}: upstream gone 이지만 base 에 없는 커밋 1 개`)
    has(out, "터미널 닫음 term_c (CLOSED #1)")
    has(calls(), "orca terminal close --terminal term_c")
    has(calls(), "orca orchestration worker-release --dispatch ctx_c")
    // 같은 경로의 다른 터미널은 닫지 않는다
    lacks(calls(), "--terminal term_user_shell")
    assert.ok(branches().has("closed-a"))
  })

  test("열린 PR 의 끝난 dispatch 터미널은 남긴다", async () => {
    const path = worktree("open-a")
    fx.prs["open-a"] = ["OPEN", git("-C", path, "rev-parse", "HEAD")]
    fx.prAuthors["open-a"] = "me"
    finishedWorker(path)
    const out = await runSweep(["--run", "run_x", "--apply"])
    exists(path, out)
    lacks(calls(), "terminal close")
    lacks(calls(), "worker-release")
    lacks(calls(), "repos.currentUser")
  })

  test("다른 작성자의 CLOSED PR 이면 터미널을 남긴다", async () => {
    const path = closedWorktree("closed-theirs", { author: "other" })
    const out = await runSweep(["--run", "run_x", "--apply"])
    exists(path, out)
    lacks(calls(), "terminal close")
    lacks(calls(), "worker-release")
  })

  test("cherry 판정을 통과한 CLOSED PR 은 터미널을 닫고 워크트리는 유예에 맡긴다", async () => {
    const path = closedWorktree("closed-folded", { intoBase: true })
    const out = await runSweep(["--run", "run_x", "--apply"])
    handedOver(path, out)
    has(out, "upstream gone, base 에 없는 커밋 0 개")
    has(calls(), "orca terminal close --terminal term_c")
    has(calls(), "orca orchestration worker-release --dispatch ctx_c")
    assert.ok(branches().has("closed-folded"))
  })

  test("upstream 이 남은 CLOSED PR 은 터미널만 닫고 워크트리를 남긴다", async () => {
    const path = closedWorktree("closed-up")
    const dry = await runSweep(["--run", "run_x"])
    has(dry, "닫을 것: term_c (CLOSED #1)")
    lacks(calls(), "terminal close")
    const out = await runSweep(["--run", "run_x", "--apply"])
    exists(path, out)
    has(out, `남김 ${path}: PR CLOSED, upstream 이 남아 있다`)
    has(calls(), "orca terminal close --terminal term_c")
    has(calls(), "orca orchestration worker-release --dispatch ctx_c")
  })

  test("before-cleanup 이 거부하면 CLOSED PR 의 터미널도 닫지 않는다", async () => {
    const path = closedWorktree("closed-hook", { intoBase: true })
    hook("before-cleanup", 10, "저장소가 남긴다")
    const out = await runSweep(["--run", "run_x", "--remove-kept", path, "--apply"])
    exists(path, out)
    has(out, `남김 ${path}: 저장소 핸들러 거부`)
    lacks(calls(), "terminal close")
    lacks(calls(), "worker-release")
  })

  test("내 PR 의 작성자를 정하지 못하면 터미널을 닫지 않고 2 로 끝난다", async () => {
    fx.ghUser = ""
    const path = closedWorktree("closed-unknown")
    const done = await runSweepFull(["--run", "run_x", "--apply"], { code: 2 })
    exists(path, done.stdout)
    has(done.stderr, "내 PR 의 작성자를 정하지 못해")
    lacks(calls(), "terminal close")
    lacks(calls(), "worker-release")
  })

  test("다른 Run 의 worker 가 이어 쓰는 터미널이거나 끝났는지 모르는 dispatch 가 있으면 CLOSED PR 의 터미널을 닫지 않는다", async () => {
    const path = closedWorktree("closed-shared")
    fx.allWorkers = [{ runId: "run_other", dispatchId: "ctx_o", dispatchStatus: "completed", agentTerminalHandle: "term_c" }]
    const shared = await runSweep(["--run", "run_x", "--apply"])
    exists(path, shared)
    lacks(calls(), "terminal close")
    fx.allWorkers = []
    fx.workers.push({ dispatchId: "ctx_unsure", dispatchStatus: "dispatched", workerState: "abandoned", resource: { worktreeId: `x::${path}` } })
    const unsure = await runSweep(["--run", "run_x", "--remove-kept", path, "--apply"])
    exists(path, unsure)
    lacks(calls(), "terminal close")
  })

  test("--run 이 없으면 CLOSED PR 의 터미널을 닫지 않는다", async () => {
    const path = closedWorktree("closed-norun")
    const out = await runSweep(["--apply"])
    exists(path, out)
    lacks(calls(), "terminal close")
    lacks(calls(), "repos.currentUser")
  })
})

describe("옛 경로", () => {})
