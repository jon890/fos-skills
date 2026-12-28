// 주인 없는 대상의 수집이 확인에 실패하거나 주인이 있는 경우를 지울 대상으로 내지 않는지 본다.
// 설계의 "확인할 예외" 가운데 막는 조건이다. 실제 Orca, gh, lsof, Docker 와 워크트리는 건드리지 않는다.

import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { beforeEach, describe } from "node:test"
import { test } from "../../../tests/helpers/repo-path-test.ts"
import { withCleanupGitHub } from "../../../tests/fixtures/cleanup-github.ts"
import { fx, git, idleShell, inWorld, save, route, squashMerge, worktree, type Row } from "../../../tests/fixtures/cleanup-sweep.ts"
import { orphanGit, type OrphanGit } from "../../../tests/fixtures/orphan-git.ts"
import { tagFirst } from "../../../tests/helpers/tag-first-git.ts"
import { COMPARE_MAX_FILES } from "../../lib/cleanup/disposable.ts"
import { followupsFile } from "../../lib/advance/followups.ts"
import { recordLaunch } from "../../lib/launch/launched.ts"
import { holdRelaunch } from "../../lib/launch/relaunch-hold.ts"
import { allWorkers } from "../../lib/cleanup/ownership.ts"
import { withRun } from "../../lib/proc.ts"
import { saveText } from "../../lib/fs.ts"
import { dedicatedFolder } from "../../lib/cleanup/orphan-repos.ts"
import { collectOrphans, type Target } from "./orphan-collect.ts"

let world: OrphanGit
let docker: (args: string[]) => { code: number; stdout: string; stderr: string; timedOut: boolean }

const answer = (code: number, stdout = "", stderr = "") => ({ code, stdout, stderr, timedOut: false })

beforeEach(() => {
  world = orphanGit(fx.git)
  // 지울 수 있는 것은 전용 폴더 안의 워크트리뿐이다
  fx.wts = dedicatedFolder(fx.repo)
  docker = () => answer(0)
  fx.answers.set(join(fx.bin, "docker"), (args) => docker(args))
})

async function collect(only?: { branch: string }, runner = route): Promise<Target[]> {
  save()
  const before = { ...process.env }
  Object.assign(process.env, fx.env)
  delete process.env.ORCA_TERMINAL_HANDLE
  delete process.env.ORCH_DIR
  try {
    const done = await inWorld(() => withRun(runner, () => withCleanupGitHub(fx.env, () => collectOrphans({ repo: fx.repo, base: "main", allWorkers: () => allWorkers(), only }))))
    assert.ok(done.ok, done.ok ? "" : done.reason)
    return done.targets
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in before)) delete process.env[key]
    Object.assign(process.env, before)
  }
}

async function of(branch: string): Promise<Target> {
  const found = (await collect()).find((target) => target.branch === branch)
  assert.ok(found, `${branch} 가 대상에 없다`)
  return found
}

function merged(name: string): string {
  const path = worktree(name)
  squashMerge(name, path)
  return path
}

function commit(path: string, file: string): void {
  writeFileSync(join(path, file), file)
  git("-C", path, "add", "-A")
  git("-C", path, "commit", "-q", "-m", file)
}

const kind = async (branch: string) => (await of(branch)).verdict.kind
const reasons = async (branch: string) => (await of(branch)).verdict.reasons.join(" / ")

function shellAt(path: string, lastOutputAt: unknown = Date.now() - 2 * 60 * 60 * 1000): ReturnType<typeof idleShell> {
  const shell = idleShell(path)
  fx.terminals = [{ handle: shell.handle, worktreePath: path, lastOutputAt }]
  fx.processes = shell.processes
  return shell
}

function row(path: string, dispatch: string, over: Row = {}): Row {
  return {
    dispatchId: dispatch,
    dispatchStatus: "failed",
    workerState: "abandoned",
    runId: "run_a",
    resource: { worktreeId: `x::${path}` },
    projection: { stage: { detail: "terminal_missing" } },
    ...over,
  }
}

describe("주인 없는 대상의 수집", () => {
  test("squash 머지되고 남은 것이 없는 워크트리와 브랜치는 지울 대상이다", async () => {
    merged("done")
    const target = await of("done")
    assert.equal(target.verdict.kind, "delete", target.verdict.reasons.join(" / "))
    assert.ok(target.fingerprint)
  })

  test("원격에 기준 브랜치와 이름이 같은 태그가 있어도 지금 기준 브랜치로 커밋이 들어갔는지 본다", async (t) => {
    const path = worktree("tagged-base")
    const head = git("-C", path, "rev-parse", "HEAD")
    const origin = git("-C", fx.repo, "remote", "get-url", "origin")
    git("-C", origin, "update-ref", "refs/tags/main", "refs/heads/main")
    git("-C", origin, "update-ref", "refs/heads/main", head)
    tagFirst(t, fx.git, "main")
    assert.equal(await kind("tagged-base"), "delete", await reasons("tagged-base"))
    assert.equal(git("-C", fx.repo, "rev-parse", "refs/remotes/origin/main"), head)
  })

  test("기준 브랜치를 받지 못하면 옛 기준에 커밋이 있어도 모름이다", async () => {
    merged("no-fetch")
    const run = fx.git.run.bind(fx.git)
    fx.git.run = (args, call) => (args.includes("fetch") ? { code: 128, stdout: "", stderr: "fatal: unable to access\n", timedOut: false } : run(args, call))
    const target = await of("no-fetch")
    assert.equal(target.checks.commits?.state, "unknown")
    assert.notEqual(target.verdict.kind, "delete")
  })

  test("이름만 비슷한 열린 PR 의 head 를 받지 못하면 PR 이 없다고 보지 않고 모름이다", async () => {
    worktree("me/variant", { commits: 0, push: false })
    fx.prs.variant = ["OPEN", "f".repeat(40)]
    const target = await of("me/variant")
    assert.equal(target.checks.openPr?.state, "unknown", target.verdict.reasons.join(" / "))
    assert.notEqual(target.verdict.kind, "delete")
  })

  test("이름만 비슷한 머지된 PR 의 head 를 받지 못하면 남은 작업으로 알리고 그 PR 의 후속 검증은 모름으로 둔다", async () => {
    worktree("me/merged-variant", { push: false })
    fx.prs["merged-variant"] = ["MERGED", "f".repeat(40)]
    const before = await of("me/merged-variant")
    assert.equal(before.checks.followup?.state, "pass")
    assert.equal(before.checks.commits?.state, "block", before.verdict.reasons.join(" / "))
    assert.equal(before.verdict.kind, "notify", before.verdict.reasons.join(" / "))
    assert.match(before.verdict.reasons.join(" / "), /PR #1 의 head 를 받지 못했다/)
    saveText(followupsFile(fx.repo), JSON.stringify({ items: [{ pr: 1, text: "배포 확인" }] }))
    assert.equal((await of("me/merged-variant")).checks.followup?.state, "unknown")
  })

  test("이름이 같은 머지된 PR 의 head 를 받지 못하면 그 사정을 덧붙여 남은 작업으로 알린다", async () => {
    worktree("same-name", { push: false })
    fx.prs["same-name"] = ["MERGED", "f".repeat(40)]
    const target = await of("same-name")
    assert.equal(target.verdict.kind, "notify")
    assert.match(target.verdict.reasons.join(" / "), /base 에 없는 커밋이 있다\(머지된 PR #1 의 head 를 받지 못했다\)/)
  })

  test("얕은 클론에서는 조상이 아니라는 답을 믿지 않아 이름이 비슷한 열린 PR 을 모름으로 둔다", async () => {
    worktree("me/shallow", { push: false })
    fx.prs.shallow = ["OPEN", git("-C", worktree("elsewhere"), "rev-parse", "HEAD")]
    assert.equal((await of("me/shallow")).checks.openPr?.state, "pass")
    const run = fx.git.run.bind(fx.git)
    fx.git.run = (args, call) => (args.includes("--is-shallow-repository") ? answer(0, "true\n") : run(args, call))
    assert.equal((await of("me/shallow")).checks.openPr?.state, "unknown")
  })

  for (const [what, failed] of [
    ["출력 한도를 넘으면", answer(1, "", "ENOBUFS: 출력이 한도 1 바이트를 넘어 자식을 끝냈다")],
    ["시간을 넘기면", { ...answer(124), timedOut: true }],
  ] as const) {
    test(`조상 확인이 ${what} 이름이 비슷한 열린 PR 을 모름으로 둔다`, async () => {
      worktree("me/cut", { push: false })
      fx.prs.cut = ["OPEN", git("-C", worktree("elsewhere"), "rev-parse", "HEAD")]
      const run = fx.git.run.bind(fx.git)
      fx.git.run = (args, call) => (args.includes("--is-ancestor") ? failed : run(args, call))
      assert.equal((await of("me/cut")).checks.openPr?.state, "unknown")
    })
  }

  test("받지 못한 머지된 PR 이 있어도 커밋이 모두 기준에 있으면 지울 대상이다", async () => {
    worktree("all-in", { commits: 0, push: false })
    fx.prs["all-in"] = ["MERGED", "f".repeat(40)]
    assert.equal(await kind("all-in"), "delete", await reasons("all-in"))
  })

  test("닫힌 PR 의 head 를 받지 못해도 후속 검증이 없고 커밋이 모두 기준에 있으면 정리를 막지 않는다", async () => {
    worktree("me/closed-variant", { commits: 0, push: false })
    fx.prs["closed-variant"] = ["CLOSED", "f".repeat(40)]
    assert.equal(await kind("me/closed-variant"), "delete", await reasons("me/closed-variant"))
  })

  test("브랜치의 끝 커밋을 읽지 못하면 지울 대상이 아니다", async () => {
    worktree("no-tip", { commits: 0, push: false })
    const run = fx.git.run.bind(fx.git)
    fx.git.run = (args, call) => (args.at(-1) === "refs/heads/no-tip^{commit}" ? { code: 128, stdout: "", stderr: "fatal: unable to read\n", timedOut: false } : run(args, call))
    assert.equal(await kind("no-tip"), "keep", await reasons("no-tip"))
  })

  test("추적 파일 목록을 읽지 못하면 compose 파일이 없다고 보지 않는다", async () => {
    const path = worktree("no-list")
    mkdirSync(join(path, "deploy"))
    commit(path, "deploy/compose.yaml")
    git("-C", path, "push", "-q")
    squashMerge("no-list", path)
    docker = () => answer(1, "", "Cannot connect to the Docker daemon at unix:///nonexistent/docker.sock. Is the docker daemon running?")
    const run = fx.git.run.bind(fx.git)
    fx.git.run = (args, call) => (args.at(-1) === "ls-files" ? { code: 128, stdout: "", stderr: "fatal: unable to read\n", timedOut: false } : run(args, call))
    assert.equal(await kind("no-list"), "keep", await reasons("no-list"))
  })

  test("기준 브랜치는 다른 git 명령과 같은 120초까지 받는다", async () => {
    merged("slow-fetch")
    const limits: unknown[] = []
    const spy: typeof route = (argv, opts) => {
      if (argv.includes("fetch")) limits.push(opts?.timeoutMs)
      return route(argv, opts)
    }
    await collect(undefined, spy)
    assert.deepEqual(limits, [120_000])
  })

  test("squash 머지 뒤 커밋이 더 있으면 남은 작업으로 알린다", async () => {
    const path = merged("more")
    commit(path, "after.txt")
    assert.equal(await kind("more"), "notify", await reasons("more"))
    assert.match(await reasons("more"), /base 에 없는 커밋/)
  })

  test("기준이 아닌 브랜치로 머지된 PR 의 브랜치는 알리고 지우지 않는다", async () => {
    const path = worktree("stacked")
    const head = squashMerge("stacked", path)
    fx.prs.stacked = ["MERGED", head, false, "feature/parent"]
    assert.equal(await kind("stacked"), "notify", await reasons("stacked"))
  })

  test("열린 PR 이 있으면 주인이 있어 알리지 않는다", async () => {
    const path = worktree("open")
    fx.prs.open = ["OPEN", git("-C", path, "rev-parse", "HEAD")]
    assert.equal(await kind("open"), "owned")
  })

  test("살아 있는 worker 의 워크트리는 알리지 않는다", async () => {
    const path = merged("live")
    fx.allWorkers = [row(path, "ctx_1", { dispatchStatus: "dispatched", workerState: "working", projection: {} })]
    assert.equal(await kind("live"), "owned")
  })

  test("한 Run 은 끊김이고 다른 Run 은 모름이면 주인이 있다고 본다", async () => {
    const path = merged("two-runs")
    fx.allWorkers = [row(path, "ctx_lost"), row(path, "ctx_unknown", { runId: "run_b", projection: {} })]
    assert.equal(await kind("two-runs"), "owned")
  })

  test("끊김만 남으면 지울 대상이고 이어 갈 dispatch 를 기억한다", async () => {
    const path = merged("lost")
    fx.allWorkers = [row(path, "ctx_lost")]
    const target = await of("lost")
    assert.equal(target.verdict.kind, "delete", target.verdict.reasons.join(" / "))
    assert.deepEqual(target.lost, ["ctx_lost"])
  })

  test("남김 표시한 워크트리는 이유를 적지 않았어도 알리지 않는다", async () => {
    world.locks.set(worktree("marked"), "보관")
    world.locks.set(merged("marked-bare"), "")
    assert.equal(await kind("marked"), "marked")
    assert.equal(await kind("marked-bare"), "marked")
  })

  test("worker 목록을 읽지 못하면 지울 대상이 아니다", async () => {
    merged("no-workers")
    fx.orcaFail = true
    assert.equal(await kind("no-workers"), "keep")
  })

  test("터미널 목록이 잘리면 지울 대상이 아니다", async () => {
    merged("truncated")
    fx.answers.set(join(fx.bin, "orca"), (args) => (args[0] === "terminal" && args[1] === "list" ? answer(0, JSON.stringify({ ok: true, result: { terminals: [], truncated: true } })) : null) as never)
    assert.equal(await kind("truncated"), "keep")
  })

  test("lsof 가 목록 없이 오류만 내면 지울 대상이 아니다", async () => {
    merged("lsof")
    fx.answers.set(join(fx.bin, "lsof"), () => answer(1, "", "lsof: boom"))
    assert.equal(await kind("lsof"), "keep")
  })

  test("후속 검증 파일이 깨졌으면 지울 대상이 아니고 파일을 옮기지 않는다", async () => {
    merged("followups")
    saveText(followupsFile(fx.repo), "{broken")
    assert.equal(await kind("followups"), "keep")
    assert.match(await reasons("followups"), /후속 검증 파일/)
  })

  test("에이전트 터미널이 있으면 알리지 않는다", async () => {
    const path = merged("agent")
    fx.terminals = [{ handle: "term_a", worktreePath: path, agentIdentity: "claude" }]
    assert.equal(await kind("agent"), "owned")
  })

  test("출력이 1시간 넘게 없는 빈 셸만 있으면 지울 대상이고, 최근 출력이 있으면 남긴다", async () => {
    const path = merged("shell")
    shellAt(path)
    assert.equal(await kind("shell"), "delete", await reasons("shell"))
    shellAt(path, Date.now())
    assert.equal(await kind("shell"), "keep")
  })

  test("작업 폴더를 옮긴 터미널과 Orca 밖에서 띄운 셸이 있으면 남긴다", async () => {
    const path = merged("moved")
    const shell = shellAt(path)
    fx.processes = []
    assert.equal(await kind("moved"), "keep")
    fx.processes = [
      { ...shell.processes[0], ppid: 700 },
      { pid: 700, ppid: 1, cwd: fx.tmp, command: "tmux" },
    ]
    assert.equal(await kind("moved"), "keep")
  })

  test("커밋 안 된 변경이 있고 남은 프로세스도 있으면 알리고 지우지 않는다", async () => {
    const path = merged("dirty")
    writeFileSync(join(path, "new.txt"), "x")
    fx.held = [path]
    const target = await of("dirty")
    assert.equal(target.verdict.kind, "notify")
    assert.equal(target.dirtyCount, 1)
  })

  test("status 에 안 보이게 표시한 파일이 있으면 알린다", async () => {
    const path = merged("assume")
    world.marks.set(path, { "assume0.txt": "h" })
    assert.equal(await kind("assume"), "notify")
  })

  test("멈춘 작업이 없는 브랜치 워크트리의 지문은 끝 커밋, 상태, 색인, HEAD reflog 의 마지막 줄만 섞은 값이다", async () => {
    // 여기에 무엇이든 더 섞으면 이미 세던 유예가 모두 처음부터 다시 간다
    const path = merged("steady")
    const seen = ["rev-parse HEAD", "status --porcelain -z", "ls-files --stage -z"].map((command) => `${git("-C", path, ...command.split(" "))}\0`)
    seen.push(`${git("-C", path, "reflog", "show", "--format=%H %gd", "--date=unix", "HEAD").split("\n")[0]}\0`)
    assert.equal((await of("steady")).fingerprint, createHash("sha256").update(seen.join("")).digest("hex").slice(0, 16))
  })

  for (const [file, name] of [
    ["MERGE_HEAD", "merge"],
    ["MERGE_AUTOSTASH", "merge"],
    ["BISECT_LOG", "bisect"],
    ["rebase-apply/applying", "git am"],
    ["rebase-merge/autostash", "rebase"],
  ]) {
    test(`브랜치 워크트리에 멈춘 ${name} 의 ${file} 가 있으면 상태가 깨끗해도 알리고, 끝내면 지문이 전과 같다`, async () => {
      const path = merged("stopped")
      const before = await of("stopped")
      const at = join(git("-C", path, "rev-parse", "--absolute-git-dir"), file)
      mkdirSync(dirname(at), { recursive: true })
      writeFileSync(at, `${"a".repeat(40)}\n`)
      const target = await of("stopped")
      assert.deepEqual([target.verdict.kind, target.verdict.reasons], ["notify", [`진행 중인 ${name}`]])
      assert.notEqual(target.fingerprint, before.fingerprint)
      writeFileSync(join(path, "new.txt"), "x")
      assert.deepEqual((await of("stopped")).verdict.reasons, [`커밋 안 된 변경 1개, 진행 중인 ${name}`])
      rmSync(join(path, "new.txt"))
      rmSync(at)
      if (file.includes("/")) rmSync(dirname(at), { recursive: true })
      const after = await of("stopped")
      assert.deepEqual([after.verdict.kind, after.fingerprint], ["delete", before.fingerprint])
    })
  }

  test("그 브랜치에서 만든 stash 가 있으면 알린다", async () => {
    merged("stashed")
    world.stashes = ["WIP on stashed: 1234567 work"]
    assert.equal(await kind("stashed"), "notify")
  })

  test("고친 .env.local 이 있으면 알리고 파일 이름만 모은다", async () => {
    const path = merged("env")
    writeFileSync(join(fx.repo, ".git", "info", "exclude"), ".env*\n")
    writeFileSync(join(path, ".env.local"), "SECRET=1")
    const target = await of("env")
    assert.equal(target.verdict.kind, "notify", target.verdict.reasons.join(" / "))
    assert.deepEqual(target.keptIgnored, [".env.local"])
    assert.ok(!JSON.stringify(target).includes("SECRET"))
  })

  test("compose 파일이 있는 워크트리는 Docker 데몬이 꺼져 있으면 지울 대상이 아니다", async () => {
    const path = worktree("compose")
    commit(path, "compose.yaml")
    git("-C", path, "push", "-q")
    squashMerge("compose", path)
    docker = () => answer(1, "", "Cannot connect to the Docker daemon at unix:///nonexistent/docker.sock. Is the docker daemon running?")
    assert.equal(await kind("compose"), "keep", await reasons("compose"))
  })

  test("멈춘 컨테이너에 볼륨이 붙어 있으면 남긴다", async () => {
    const path = merged("volume")
    const container = { Id: "c1", Name: "/db", State: { Running: false }, Config: { Labels: { "com.docker.compose.project.working_dir": path } }, Mounts: [{ Type: "volume", Name: "data" }] }
    docker = (args) => answer(0, args[0] === "ps" ? "c1\n" : JSON.stringify([container]))
    assert.equal(await kind("volume"), "keep")
    assert.match(await reasons("volume"), /볼륨/)
  })

  test("안에 다른 워크트리가 있으면 남긴다", async () => {
    const path = merged("outer")
    git("-C", fx.repo, "worktree", "add", "-q", "-b", "inner", join(path, "inner"), "origin/main")
    assert.notEqual(await kind("outer"), "delete")
  })

  test("전용 폴더 밖 워크트리는 남은 작업이 없어도 알린다", async () => {
    fx.wts = join(fx.tmp, "elsewhere")
    mkdirSync(fx.wts, { recursive: true })
    merged("outside")
    assert.equal(await kind("outside"), "notify")
  })

  test("워크트리 없는 브랜치는 기준에 다 들어갔으면 지울 대상이고 앞선 커밋이 있으면 알린다", async () => {
    const gone = merged("branch-merged")
    git("-C", fx.repo, "worktree", "remove", "--force", gone)
    const ahead = worktree("branch-ahead", { push: false })
    git("-C", fx.repo, "worktree", "remove", "--force", ahead)
    assert.equal(await kind("branch-merged"), "delete", await reasons("branch-merged"))
    assert.equal(await kind("branch-ahead"), "notify", await reasons("branch-ahead"))
    assert.equal((await of("branch-ahead")).ahead, 1)
  })

  test("rebase 중인 브랜치는 지울 대상이 아니다", async () => {
    const path = merged("rebasing")
    git("-C", path, "checkout", "-q", "--detach")
    const head = git("-C", path, "rev-parse", "--path-format=absolute", "--git-path", "rebase-merge/head-name")
    mkdirSync(dirname(head), { recursive: true })
    writeFileSync(head, "refs/heads/rebasing\n")
    assert.equal(await kind("rebasing"), "keep", await reasons("rebasing"))
    assert.match(await reasons("rebasing"), /rebase 중/)
  })

  test("upstream 이 기준 브랜치여도 기준에서 올린 열린 PR 은 그 브랜치의 주인이 아니다", async () => {
    const path = merged("from-main")
    git("-C", path, "config", "branch.from-main.merge", "refs/heads/main")
    fx.prs.main = ["OPEN", git("-C", fx.repo, "rev-parse", "main"), false, "release/next"]
    assert.notEqual(await kind("from-main"), "owned", await reasons("from-main"))
  })

  test("끊긴 dispatch 가 여럿이면 모두 기억한다", async () => {
    const path = merged("two-lost")
    fx.allWorkers = [row(path, "ctx_one"), row(path, "ctx_two", { runId: "run_b" })]
    assert.deepEqual((await of("two-lost")).lost.sort(), ["ctx_one", "ctx_two"])
  })

  test("추적하던 폴더를 파일로 바꾼 워크트리도 남은 작업으로 읽고 지문을 낸다", async () => {
    const path = merged("swapped")
    mkdirSync(join(path, "a"), { recursive: true })
    commit(path, "a/b")
    rmSync(join(path, "a"), { recursive: true })
    writeFileSync(join(path, "a"), "x")
    const target = await of("swapped")
    assert.equal(target.verdict.kind, "notify", target.verdict.reasons.join(" / "))
    assert.ok(target.fingerprint)
    assert.doesNotMatch(target.verdict.reasons.join(" / "), /ENOTDIR/)
  })

  test("남긴 폴더 안의 다시 만들 수 있는 것이 바뀌어도 지문은 같다", async () => {
    const path = merged("cached")
    writeFileSync(join(fx.repo, ".git", "info", "exclude"), "data/\nnode_modules/\n")
    mkdirSync(join(path, "data", "node_modules"), { recursive: true })
    for (let i = 0; i <= COMPARE_MAX_FILES; i++) writeFileSync(join(path, "data", `${i}`), "a")
    writeFileSync(join(path, "data", "node_modules", "dep"), "a")
    const before = (await of("cached")).fingerprint
    writeFileSync(join(path, "data", "node_modules", "dep"), "bbbb")
    assert.equal((await of("cached")).fingerprint, before)
    writeFileSync(join(path, "data", "7"), "bbbb")
    assert.notEqual((await of("cached")).fingerprint, before)
  })

  test("남은 작업을 확인한 뒤 다른 확인이 실패해도 알림 대상으로 남는다", async () => {
    const path = merged("late-failure")
    writeFileSync(join(path, "compose.yml"), "services: {}\n")
    fx.answers.set(join(fx.bin, "docker"), () => {
      throw new Error("docker 가 터졌다")
    })
    const target = await of("late-failure")
    assert.equal(target.verdict.kind, "notify", target.verdict.reasons.join(" / "))
    assert.match(target.verdict.reasons.join(" / "), /커밋 안 된 변경/)
    assert.equal(target.verdict.unknown, true)
  })

  test("브랜치와 같은 이름의 태그가 있어도 그 브랜치 이름으로 읽는다", async () => {
    const path = worktree("tagged", { push: false })
    git("-C", fx.repo, "worktree", "remove", "--force", path)
    world.tagged.add("tagged")
    assert.equal(await kind("tagged"), "notify", await reasons("tagged"))
  })

  test("무시되는 폴더 안의 다시 만들 수 있는 폴더는 git 에 묻지 않고 뺀다", async () => {
    const path = merged("many-caches")
    writeFileSync(join(fx.repo, ".git", "info", "exclude"), "data/\n__pycache__/\n")
    for (let i = 0; i <= COMPARE_MAX_FILES; i++) {
      if (i === 0) mkdirSync(join(path, "data"), { recursive: true })
      writeFileSync(join(path, "data", `${i}`), "a")
    }
    for (const pkg of ["one", "two", "three"]) mkdirSync(join(path, "data", pkg, "__pycache__"), { recursive: true })
    fx.gitCalls.length = 0
    assert.ok((await of("many-caches")).fingerprint)
    assert.deepEqual(
      fx.gitCalls.filter((call) => call.includes("check-ignore") && call.includes("__pycache__")),
      [],
    )
  })

  test("초기화하지 않은 서브모듈 폴더에 파일이 있으면 지울 대상이 되지 않고, 비어 있으면 막지 않는다", async () => {
    const path = merged("uninit")
    mkdirSync(join(path, "sub"), { recursive: true })
    world.gitlinks.set(path, ["sub"])
    assert.equal((await of("uninit")).checks.submodules?.state, "pass")
    writeFileSync(join(path, "sub", "memo.txt"), "only here")
    assert.equal((await of("uninit")).checks.submodules?.state, "block")
  })

  test(".orch/scratch 의 남긴 폴더 안 out 이 바뀌면 지문이 달라진다", async () => {
    const path = merged("scratch")
    writeFileSync(join(fx.repo, ".git", "info", "exclude"), ".orch/\n")
    mkdirSync(join(path, ".orch", "scratch", "out"), { recursive: true })
    for (let i = 0; i <= COMPARE_MAX_FILES; i++) writeFileSync(join(path, ".orch", "scratch", `${i}`), "a")
    writeFileSync(join(path, ".orch", "scratch", "out", "result"), "a")
    const before = (await of("scratch")).fingerprint
    writeFileSync(join(path, ".orch", "scratch", "out", "result"), "bbbb")
    assert.notEqual((await of("scratch")).fingerprint, before)
  })

  test("초기화한 서브모듈이 있으면 그 확인이 막아 지울 대상이 되지 않는다", async () => {
    const path = merged("submodule")
    mkdirSync(join(path, "sub"), { recursive: true })
    writeFileSync(join(path, "sub", ".git"), "gitdir: elsewhere\n")
    world.gitlinks.set(path, ["sub"])
    const target = await of("submodule")
    assert.equal(target.checks.submodules?.state, "block")
    assert.match(await reasons("submodule"), /서브모듈 폴더에 파일이 있다: sub\. .*직접 확인해/)
    assert.notEqual(target.verdict.kind, "delete")
  })

  test("지운 서브모듈의 저장소가 워크트리의 git 폴더에 남아 있으면 지울 대상으로 보지 않는다", async () => {
    const path = merged("deinit")
    const dir = git("-C", path, "rev-parse", "--absolute-git-dir")
    mkdirSync(join(dir, "modules", "sub"), { recursive: true })
    assert.equal(await kind("deinit"), "keep", await reasons("deinit"))
    assert.match(await reasons("deinit"), /서브모듈 저장소가 남아 있다/)
  })

  test("기준과 release 브랜치, 열린 PR 의 base 는 대상이 아니다", async () => {
    git("-C", fx.repo, "branch", "release/1.0")
    git("-C", fx.repo, "branch", "parent")
    fx.openBases = ["parent"]
    assert.deepEqual(
      (await collect()).map((target) => target.branch),
      [],
    )
  })

  test("오래 쓰는 브랜치와 그 워크트리는 기준에 다 들어갔어도 대상이 아니다", async () => {
    for (const branch of ["develop", "production"]) git("-C", fx.repo, "branch", branch)
    worktree("staging", { commits: 0, push: false })
    assert.deepEqual(
      (await collect()).map((target) => target.branch),
      [],
    )
  })

  test("사람이 이름을 준 확인(cleanup discard)은 오래 쓰는 브랜치도 전처럼 읽는다", async () => {
    git("-C", fx.repo, "branch", "develop")
    assert.deepEqual(
      (await collect({ branch: "develop" })).map((target) => target.branch),
      ["develop"],
    )
  })

  test("rebuildable 이 틀린 값이면 한 글자씩 나눠 읽지 않고 모름으로 남긴다", async () => {
    const path = worktree("bad-config")
    writeFileSync(join(path, ".gitignore"), "b/\n")
    git("-C", path, "add", "-A")
    git("-C", path, "commit", "-q", "-m", "ignore")
    squashMerge("bad-config", path)
    mkdirSync(join(path, "b"))
    writeFileSync(join(path, "b", "notes.txt"), "남길 글")
    mkdirSync(join(fx.repo, ".orch"), { recursive: true })
    writeFileSync(join(fx.repo, ".orch", "config.json"), JSON.stringify({ cleanup: { orphan: { rebuildable: "build" } } }))
    const target = await of("bad-config")
    assert.equal(target.verdict.kind, "keep", target.verdict.reasons.join(" / "))
    assert.equal(target.verdict.unknown, true)
    assert.match(target.verdict.reasons.join(" / "), /rebuildable/)
    assert.deepEqual(target.droppedDirs, [])
  })

  test("워크트리 경로가 없는 살아 있는 dispatch 도 띄우기 기록이나 그 경로의 터미널로 찾아 주인으로 센다", async () => {
    const byRecord = merged("by-record")
    const byTerminal = merged("by-terminal")
    recordLaunch(fx.repo, { dispatch: "ctx_record", branch: "by-record", worktree: byRecord, run: "run_a", terminal: null })
    fx.terminals = [{ handle: "term_live", worktreePath: byTerminal }]
    const live = { dispatchStatus: "dispatched", workerState: "working", runId: "run_a", resource: { ownershipState: "owned" } }
    fx.allWorkers = [
      { ...live, dispatchId: "ctx_record" },
      { ...live, dispatchId: "ctx_terminal", agentTerminalHandle: "term_live" },
    ]
    for (const [branch, dispatch] of [
      ["by-record", "ctx_record"],
      ["by-terminal", "ctx_terminal"],
    ]) {
      const target = await of(branch)
      assert.equal(target.verdict.kind, "owned", target.verdict.reasons.join(" / "))
      assert.deepEqual(target.checks.liveWorker, { state: "block", reason: `살아 있는 dispatch (${dispatch})` })
    }
  })

  test("머지된 PR 의 배포 뒤 할 일이 끝나지 않았으면 지울 대상이 아니다", async () => {
    merged("follow")
    saveText(followupsFile(fx.repo), JSON.stringify({ items: [{ pr: 1, text: "배포 확인" }] }))
    assert.notEqual(await kind("follow"), "delete")
    assert.match(await reasons("follow"), /PR #1 의 후속 검증 대기/)
  })

  test("이름만 비슷한 열린 PR 이 이 브랜치의 끝 커밋을 담고 있으면 주인이 있다고 본다", async () => {
    const path = worktree("me/covered", { commits: 0, push: false })
    fx.prs.covered = ["OPEN", git("-C", path, "rev-parse", "HEAD")]
    assert.equal(await kind("me/covered"), "owned", await reasons("me/covered"))
  })

  test("끝난 worker 의 터미널을 사용자가 넘겨받았으면 빈 셸이어도 남긴다", async () => {
    const path = merged("taken")
    const shell = shellAt(path)
    fx.allWorkers = [
      {
        dispatchId: "ctx_done",
        dispatchStatus: "completed",
        workerState: "succeeded",
        runId: "run_a",
        agentTerminalHandle: shell.handle,
        resource: { ownershipState: "user_owned", retainedReason: "user_takeover", terminalHandle: shell.handle },
      },
    ]
    assert.equal(await kind("taken"), "keep", await reasons("taken"))
    assert.match(await reasons("taken"), /사용자 보유 터미널/)
  })

  test("터미널 목록에 없는 셸이 그 폴더를 쓰면 남긴다", async () => {
    const path = merged("hidden-shell")
    fx.processes = idleShell(path).processes
    assert.equal(await kind("hidden-shell"), "keep", await reasons("hidden-shell"))
    assert.match(await reasons("hidden-shell"), /셸 수가 터미널 수와 다르다/)
  })

  test("사람이 본 뒤 남긴 무시 폴더의 안쪽 파일이 바뀌거나 stash 가 생기면 지문이 달라진다", async () => {
    const path = merged("changed")
    writeFileSync(join(fx.repo, ".git", "info", "exclude"), "data/\n")
    mkdirSync(join(path, "data", "deep"), { recursive: true })
    // 파일이 많은 폴더는 안의 파일 이름을 내지 않고 폴더째 남긴다
    for (let i = 0; i <= COMPARE_MAX_FILES; i++) writeFileSync(join(path, "data", `${i}`), "a")
    writeFileSync(join(path, "data", "deep", "notes.txt"), "a")
    const seen = await of("changed")
    assert.ok(seen.keptIgnored.includes("data/") && !seen.keptIgnored.includes("data/deep/notes.txt"))
    writeFileSync(join(path, "data", "deep", "notes.txt"), "bbbb")
    const edited = (await of("changed")).fingerprint
    assert.notEqual(edited, seen.fingerprint)
    world.stashes = ["On changed: 새 stash"]
    const stashed = await of("changed")
    assert.equal(stashed.checks.stash?.state, "block")
    assert.notEqual(stashed.fingerprint, edited)
  })

  // 답을 바꿀 git 명령. 첫 인자 하나로 가릴 수 없는 것은 함께 있어야 할 인자를 모두 적는다
  function gitAnswers(words: string[], done: ReturnType<typeof answer>): void {
    const run = fx.git.run.bind(fx.git)
    fx.git.run = (args, call) => (words.every((word) => args.includes(word)) ? done : run(args, call))
  }

  for (const [what, words, check] of [
    ["커밋 안 된 변경을", ["status", "--porcelain"], "changes"],
    ["숨긴 파일을", ["ls-files", "-v"], "changes"],
    ["색인의 서브모듈을", ["ls-files", "--stage"], "submodules"],
    ["워크트리의 git 폴더를", ["rev-parse", "--absolute-git-dir"], "submodules"],
    ["기준에 없는 커밋을", ["cherry"], "commits"],
  ] as const) {
    test(`${what} 읽지 못하면 남은 것이 없다고 보지 않고 모름으로 남긴다`, async () => {
      // 기준에 없는 커밋은 머지된 PR 이 없을 때만 센다
      if (check === "commits") worktree("unreadable", { push: false })
      else merged("unreadable")
      gitAnswers([...words], answer(128, "", "fatal: 읽을 수 없다\n"))
      const target = await of("unreadable")
      assert.equal(target.checks[check]?.state, "unknown", target.verdict.reasons.join(" / "))
      assert.notEqual(target.verdict.kind, "delete")
    })
  }

  test("기준에 없는 머지 커밋이 있으면 나머지 커밋이 모두 기준에 있어도 남은 작업으로 알린다", async () => {
    const name = "merge-only"
    const path = worktree(name, { push: false })
    const head = git("-C", path, "rev-parse", "HEAD")
    const subject = git("-C", path, "log", "-1", "--format=%s", head)
    writeFileSync(join(fx.repo, "base.txt"), "base.txt")
    git("-C", fx.repo, "add", "base.txt")
    git("-C", fx.repo, "commit", "-q", "-m", "기준의 다른 변경")
    const baseParent = git("-C", fx.repo, "rev-parse", "HEAD")
    writeFileSync(join(fx.repo, `${name}0.txt`), name)
    git("-C", fx.repo, "add", `${name}0.txt`)
    git("-C", fx.repo, "commit", "-q", "-m", subject)
    git("-C", fx.repo, "push", "-q", "origin", "main")
    assert.equal(await kind("merge-only"), "delete", await reasons("merge-only"))

    writeFileSync(join(path, "base.txt"), "base.txt")
    writeFileSync(join(path, "only-in-merge.txt"), "only-in-merge.txt")
    git("-C", path, "add", "base.txt", "only-in-merge.txt")
    git("-C", path, "commit", "-q", "-m", "머지할 파일을 색인에 담는다")
    const tree = git("-C", path, "rev-parse", "HEAD^{tree}")
    const merge = git("-C", path, "commit-tree", tree, "-p", head, "-p", baseParent, "-m", "머지할 때 변경을 더한다")
    git("-C", path, "reset", "-q", "--hard", merge)
    assert.equal(git("-C", fx.repo, "cherry", "origin/main", name), `- ${head}`)
    const target = await of(name)
    assert.equal(target.verdict.kind, "notify", target.verdict.reasons.join(" / "))
    assert.match(target.verdict.reasons.join(" / "), /base 에 없는 커밋이 있다/)
  })

  test("머지 없이 닫은 PR 의 커밋은 기준에 들어간 것으로 보지 않는다", async () => {
    const path = worktree("closed-work", { push: false })
    fx.prs["closed-work"] = ["CLOSED", git("-C", path, "rev-parse", "HEAD")]
    assert.equal(await kind("closed-work"), "notify", await reasons("closed-work"))
    assert.match(await reasons("closed-work"), /base 에 없는 커밋이 있다/)
  })

  test("PR 을 읽지 못하면 커밋이 모두 기준에 있어도 지울 대상이 아니다", async () => {
    worktree("pr-unread", { commits: 0, push: false })
    worktree("pr-none", { commits: 0, push: false })
    fx.ghRaw["pr-unread"] = "null"
    const target = await of("pr-unread")
    assert.equal(await kind("pr-none"), "delete", await reasons("pr-none"))
    assert.deepEqual(target.checks.openPr, { state: "unknown", reason: "PR 조회 실패" })
    assert.notEqual(target.verdict.kind, "delete")
  })

  test("다시 만들 수 있는 폴더 안에 있어도 다른 워크트리를 품고 있으면 남긴다", async () => {
    const path = merged("outer-cache")
    writeFileSync(join(fx.repo, ".git", "info", "exclude"), "node_modules/\n")
    git("-C", fx.repo, "worktree", "add", "-q", "-b", "inner-cache", join(path, "node_modules", "inner"), "origin/main")
    const target = await of("outer-cache")
    assert.deepEqual(target.checks.nested, { state: "block", reason: "안에 다른 워크트리가 있다" })
    assert.notEqual(target.verdict.kind, "delete")
  })

  test("띄우기를 기다리는 worker 가 쓸 워크트리나 브랜치는 주인이 있다고 보고, 지시서를 읽지 못하면 모름으로 남긴다", async () => {
    const path = merged("waiting")
    mkdirSync(join(fx.repo, ".orch", "queue"), { recursive: true })
    mkdirSync(join(fx.repo, ".orch", "specs"), { recursive: true })
    const wait = (row: Row) =>
      writeFileSync(join(fx.repo, ".orch", "queue", "launch-wait.json"), JSON.stringify([{ id: "wait-1", command: "launch", cwd: fx.repo, args: [], spec: null, registeredAt: Date.now(), ...row }]))
    const spec = join(fx.repo, ".orch", "specs", "spec-other-name.md")
    const queued = { state: "block", reason: "worker 띄우기 대기 중 (wait-1)" }

    wait({ command: "resume", worktree: path })
    assert.deepEqual((await of("waiting")).checks.launchWait, queued)
    wait({ spec })
    assert.equal((await of("waiting")).checks.launchWait?.state, "unknown")
    writeFileSync(spec, "브랜치: `waiting`\n")
    const target = await of("waiting")
    assert.deepEqual(target.checks.launchWait, queued)
    assert.equal(target.verdict.kind, "owned")
    // 결과가 난 요청은 더 기다리지 않는다
    wait({ spec, outcome: { kind: "launched", text: "ok" } })
    assert.equal(await kind("waiting"), "delete", await reasons("waiting"))
  })

  test("멈춘 worker 를 같은 워크트리에 다시 띄우려고 잡아 둔 동안은 주인이 있다고 본다", async () => {
    const path = merged("relaunch")
    holdRelaunch(fx.repo, { dispatch: "ctx_old", worktree: path } as Parameters<typeof holdRelaunch>[1])
    const target = await of("relaunch")
    assert.deepEqual(target.checks.launchWait, { state: "block", reason: "다시 띄우기를 기다리는 중" })
    assert.equal(target.verdict.kind, "owned")
  })

  test("사람이 이름을 주어도 기준 브랜치와 release 브랜치는 대상이 되지 않는다", async () => {
    git("-C", fx.repo, "update-ref", "refs/heads/release/1", git("-C", fx.repo, "rev-parse", "origin/main"))
    git("-C", fx.repo, "checkout", "-q", "-b", "away")
    for (const branch of ["main", "release/1"]) assert.deepEqual(await collect({ branch }), [], branch)
  })
})
