import assert from "node:assert/strict"
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { test } from "../../tests/helpers/repo-path-test.ts"
import { fakeBin } from "../../../../modules/testkit/fake-bin.ts"
import { moveFolder } from "../../tests/helpers/moved-folder.ts"
import { recordLaunch } from "../lib/launch/launched.ts"
import { cleanupBranches } from "./steps/branches.ts"
import type { StepContext, StepState } from "./steps/context.ts"
import { DEFAULT_DOCKER_CONTEXT, branches, calls, exists, fx, git, gone, handedOver, has, inWorld, lacks, runSweep, runSweepFull, squashMerge, worktree } from "../../tests/fixtures/cleanup-sweep.ts"

function launch(name: string, directory: string): void {
  recordLaunch(fx.repo, { dispatch: `dispatch-${name}`, branch: name, worktree: directory, run: "old", terminal: null })
}

function orphan(name: string): string {
  const directory = worktree(name)
  launch(name, directory)
  squashMerge(name, directory)
  fx.runs = { current: [] }
  return directory
}

const scoped = ["--run", "current"]
const apply = [...scoped, "--apply"]

test("끝난 Run 의 머지 워크트리는 미리 보기에 나오고 적용하면 지워진다", async () => {
  const directory = orphan("squashed")
  has(await runSweep(scoped), "worktree 와 로컬 브랜치를 지울 것 squashed")
  exists(directory, "미리 보기 뒤에 경로가 남는다")
  gone(directory, await runSweep(apply))
})

test("작업 폴더의 이름을 바꾸는 중이면 끝난 Run 의 머지 워크트리도 지우지 않고, 끝난 뒤에는 옮긴 폴더의 기록을 읽어 지운다", async () => {
  const directory = orphan("moving")
  const record = join(fx.repo, ".orch/store-gate/folder-move.json")
  mkdirSync(dirname(record), { recursive: true })
  writeFileSync(record, "{}")
  const { stderr } = await runSweepFull(apply, { code: 1 })
  has(stderr, "작업 폴더의 이름을 바꾸는 중이다")
  has(stderr, "아무것도 지우지 않았다")
  exists(directory, "이름을 바꾸는 동안에는 남긴다")
  rmSync(record)
  moveFolder(fx.repo)
  gone(directory, await runSweep(apply))
})

test("정리가 도는 사이 작업 폴더의 이름을 바꾸기 시작하면 브랜치 단계는 띄운 기록을 읽지 않고 건너뛴다", async () => {
  const directory = orphan("late")
  git("-C", fx.repo, "worktree", "remove", "--force", directory)
  mkdirSync(join(fx.repo, ".orch/store-gate"), { recursive: true })
  writeFileSync(join(fx.repo, ".orch/store-gate/folder-move.json"), "{}")
  const lines: string[] = []
  const ctx = { repo: fx.repo, args: { apply: true, base: "origin/main" }, workers: [], terminals: [], log: (line: string) => lines.push(line) }
  await inWorld(() => cleanupBranches(ctx as unknown as StepContext, { remaining: new Set(), workerBranches: new Set() } as unknown as StepState))
  assert.equal(lines.length, 1, lines.join("\n"))
  has(lines[0], "브랜치 정리 건너뜀: 작업 폴더의 이름을 바꾸는 중이다")
  assert.ok(branches().has("late"))
})

test("PR 이 없어도 기록한 브랜치가 기준 브랜치에 들어갔으면 바로 지우지 않고 유예에 맡긴다", async () => {
  const directory = worktree("in-base", { commits: 0, push: false })
  launch("in-base", directory)
  fx.runs = { current: [], old: [{ dispatchId: "dispatch-in-base", dispatchStatus: "completed" }] }
  const out = await runSweep(apply)
  has(out, "origin/main 에 머지됨")
  handedOver(directory, out)
})

test("머지 없이 닫은 PR 의 커밋 일부만 기준에 들어갔으면 나머지 커밋이 든 원격 브랜치는 지울 것으로 내지 않는다", async () => {
  const directory = worktree("closed-ahead")
  launch("closed-ahead", directory)
  fx.runs = { current: [], old: [{ dispatchId: "dispatch-closed-ahead", dispatchStatus: "completed" }] }
  const landed = git("-C", directory, "rev-parse", "HEAD")
  git("-C", directory, "push", "-q", "origin", "HEAD:main")
  git("-C", directory, "commit", "-q", "--allow-empty", "-m", "기준에 없는 커밋")
  git("-C", directory, "push", "-q", "origin", "closed-ahead")
  const head = git("-C", directory, "rev-parse", "HEAD")
  fx.prs["closed-ahead"] = ["CLOSED", head]
  fx.prCommits["1"] = [landed, head]
  git("-C", directory, "reset", "-q", "--hard", landed)
  const out = await runSweep([...scoped, "--remove-kept", directory])
  has(out, "worktree 와 로컬 브랜치를 지울 것 closed-ahead")
  has(out, "원격 브랜치 남김 closed-ahead: 끝점이 머지된 커밋과 다르다")
})

test("기록한 브랜치가 기준 브랜치에 들어갔어도 열린 PR 이 있거나 PR 을 읽지 못하면 남긴다", async () => {
  const directory = worktree("reused-base", { commits: 0, push: false })
  launch("reused-base", directory)
  fx.runs = { current: [], old: [{ dispatchId: "dispatch-reused-base", dispatchStatus: "completed" }] }
  fx.prs["reused-base"] = ["OPEN", git("-C", directory, "rev-parse", "HEAD")]
  const open = await runSweep(apply)
  has(open, `남김 ${directory}: PR OPEN, origin/main 에 머지됐는지 확인하지 못했다`)
  exists(directory, open)
  fx.prs = {}
  fx.ghRaw["reused-base"] = "null"
  const unread = await runSweep(apply)
  has(unread, `남김 ${directory}: PR 조회 실패`)
  exists(directory, unread)
})

test("프로세스가 빠지기를 기다리는 사이 새 dispatch 나 프로세스가 끝난 Run 의 워크트리를 쓰기 시작하면 끄지 않고 남긴다", async () => {
  const directory = orphan("taken-again")
  const file = join(fx.tmp, "state.json")
  // 두 번째로 프로세스를 볼 때는 터미널과 dispatch 를 이미 확인한 뒤다
  const during = async (change: (state: Record<string, unknown>) => void) => {
    let seen = 0
    fx.answers.set(join(fx.bin, "lsof"), () => {
      if (++seen !== 2) return null
      const state = JSON.parse(readFileSync(file, "utf8"))
      change(state)
      writeFileSync(file, JSON.stringify(state))
      return null
    })
    const out = await runSweep([...apply, "--kill-holders"])
    exists(directory, out)
    return out
  }
  const live = { dispatchId: "dispatch-late", dispatchStatus: "running", resource: { worktreeId: `x::${directory}` } }
  const taken = await during((state) => void ((state.runs as Record<string, unknown[]>).late = [live]))
  has(taken, "살아 있는 dispatch 가 경로를 쓴다 (dispatch-late)")
  const used = await during((state) => void (state.processes = [{ pid: 900_000_861, ppid: 1, cwd: directory, command: "node server.js" }]))
  has(used, "건너뜀: 그 경로를 쓰는 프로세스 1 개")
  lacks(used, "남은 프로세스를 끄지 않는다")
  lacks(calls(), "kill ")
})

test("경로를 모르는 다른 Run 의 dispatch 가 기록한 터미널을 쓰고 있으면 남긴다", async () => {
  const directory = worktree("shared-terminal")
  recordLaunch(fx.repo, { dispatch: "dispatch-shared", branch: "shared-terminal", worktree: directory, run: "old", terminal: "term_shared" })
  squashMerge("shared-terminal", directory)
  fx.runs = { current: [], next: [{ dispatchId: "replacement", dispatchStatus: "running", agentTerminalHandle: "term_shared" }] }
  const out = await runSweep(apply)
  has(out, "살아 있는 dispatch 가 경로를 쓴다 (replacement)")
  exists(directory, out)
})

test("띄우기 기록이 없거나 다른 브랜치의 기록만 남았으면 머지된 워크트리도 남긴다", async () => {
  const manual = worktree("manual")
  squashMerge("manual", manual, false)
  const reused = worktree("reused")
  squashMerge("reused", reused, false)
  launch("previous-branch", reused)
  fx.runs = { current: [] }
  const out = await runSweep(apply)
  for (const directory of [manual, reused]) {
    exists(directory, out)
    has(out, `건너뜀 ${directory}: 이 Run 의 워크트리가 아니다`)
  }
  lacks(calls(), "run-list")
})

test("다른 Run 에서 기록의 dispatch 나 같은 경로를 쓰고 있으면 남긴다", async () => {
  const directory = orphan("still-running")
  for (const [dispatchId, resource] of [
    ["dispatch-still-running", {}],
    ["replacement", { worktreeId: `repo::${directory}` }],
  ] as const) {
    fx.runs = { current: [], next: [{ dispatchId, resource, dispatchStatus: "running" }] }
    const out = await runSweep(apply)
    has(out, `살아 있는 dispatch 가 경로를 쓴다 (${dispatchId})`)
    exists(directory, out)
  }
  lacks(calls(), "terminal close")
  lacks(calls(), "worker-release")
})

test("다른 Run 의 dispatch 목록을 읽지 못하면 머지 워크트리도 남긴다", async () => {
  const directory = orphan("orca-failed")
  fx.runs = { current: [], old: null }
  const out = await runSweep(apply)
  has(out, "dispatch 상태와 터미널 소유 상태 조회 실패")
  exists(directory, out)
})

test("살아 있는 터미널과 하위 폴더를 쓰는 프로세스는 끝난 Run 의 워크트리도 지킨다", async () => {
  const directory = orphan("in-use")
  fx.terminals = [{ handle: "term_user", worktreePath: directory }]
  has(await runSweep(apply), "살아 있는 터미널이 있다")
  fx.terminals = []
  fx.processes = [{ pid: 501, cwd: join(directory, "subfolder"), command: "node server.js" }]
  const out = await runSweep([...apply, "--kill-holders"])
  has(out, "그 경로를 쓰는 프로세스 1 개")
  exists(directory, out)
  lacks(calls(), "terminal close")
  lacks(calls(), "-TERM 501")
})

test("머지되지 않은 브랜치와 커밋 안 된 변경이 있는 워크트리를 남긴다", async () => {
  const dirty = orphan("dirty")
  writeFileSync(join(dirty, "local.txt"), "keep")
  const unmerged = worktree("unmerged")
  launch("unmerged", unmerged)
  const out = await runSweep(apply)
  has(out, `건너뜀 ${dirty}: 커밋 안 된 변경`)
  has(out, `남김 ${unmerged}: PR 없음, origin/main 에 머지됐는지 확인하지 못했다`)
  exists(dirty, out)
  exists(unmerged, out)
})

for (const [scenario, stderr] of [
  ["Docker 소켓이 없으면", "dial unix /var/run/docker.sock: connect: no such file or directory"],
  ["Docker 데몬 연결이 거부되면", "dial unix /var/run/docker.sock: connect: connection refused"],
]) {
  test(`${scenario} 컨테이너가 없다고 보고 워크트리를 지운다`, async () => {
    const directory = orphan("docker-offline")
    fx.env.DOCKER = fakeBin(fx.tmp, "offline-docker", [
      { args: ["context", "ls"], stdout: DEFAULT_DOCKER_CONTEXT },
      { args: ["ps"], code: 1, stderr },
    ]).path
    const out = await runSweep(apply)
    has(out, "컨테이너 0개로 본다")
    gone(directory, out)
  })
}

test("Docker 데몬의 목록 조회가 권한 오류로 실패하면 워크트리를 남긴다", async () => {
  const directory = orphan("docker-denied")
  fx.env.DOCKER = fakeBin(fx.tmp, "denied-docker", [
    { args: ["context", "ls"], stdout: DEFAULT_DOCKER_CONTEXT },
    { args: ["ps"], code: 1, stderr: "Error response from daemon: permission denied" },
  ]).path
  const out = await runSweep(apply)
  has(out, 'Docker 컨테이너 목록을 읽지 못했다 (default "unix:///var/run/docker.sock": Error response from daemon: permission denied)')
  exists(directory, out)
})

for (const [scenario, source] of [
  ["하위 폴더", (directory: string) => join(directory, "data")],
  ["상위 폴더", dirname],
] as const) {
  test(`실행 중인 Docker 컨테이너가 ${scenario}를 마운트하면 워크트리를 남긴다`, async () => {
    const directory = orphan("docker-mounted")
    const inspect = [{ Id: "live", Name: "/holder", State: { Running: true }, Mounts: [{ Type: "bind", Source: source(directory) }] }]
    const docker = fakeBin(fx.tmp, "mount-docker", [
      { args: ["context", "ls"], stdout: DEFAULT_DOCKER_CONTEXT },
      { args: ["ps"], stdout: "live\n" },
      { args: ["container", "inspect", "live"], stdout: JSON.stringify(inspect) },
    ])
    fx.env.DOCKER = docker.path
    const out = await runSweep(apply)
    has(out, "Docker 컨테이너 holder 가 경로를 쓴다")
    exists(directory, out)
    assert.ok(!docker.calls().some((call) => call.argv.includes("rm")))
  })
}
