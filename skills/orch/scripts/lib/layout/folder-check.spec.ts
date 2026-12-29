// lib/layout/folder-check.ts 의 이동 조건을 하나씩 어긋나게 해, 이유를 내고 파일을 하나도 바꾸지 않는지 본다. 프로세스와 worker 목록은 손으로 준다.
import assert from "node:assert/strict"
import { mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { beforeEach, test } from "node:test"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { BUNDLE, folderRepo, orch, proc, type FolderRepo } from "../../../tests/helpers/folder-repo.ts"
import { LookupError } from "../cleanup/ownership.ts"
import { FOLDER_MARKER_TEXT, workFolder } from "../folder-place.ts"
import { moveFolderWhenIdle, moveWorktreesWhenIdle, placeProblem, worktreesLeft } from "./folder-check.ts"
import { ignoreSession, orchRun } from "./folder-process.ts"

let at: FolderRepo
let repo = ""

beforeEach(() => {
  at = folderRepo()
  repo = at.repo
})

const move = (to: "new" | "old" = "new") => at.inGit(() => moveFolderWhenIdle(repo, to, at.looks))
const live = (more: Record<string, unknown> = {}) => ({ dispatchId: "ctx_1", dispatchStatus: "running", workerState: "working", ...more })
const worktreeRow = (path: string, dispatchId = "ctx_1") => live({ dispatchId, resource: { worktreeId: `id::${path}` } })

async function kept(reason: RegExp, to: "new" | "old" = "new"): Promise<void> {
  const before = at.files()
  const answer = await move(to)
  assert.equal(answer.kind, "deferred", JSON.stringify(answer))
  assert.match((answer as { reason: string }).reason, reason)
  assert.deepEqual(at.files(), before, "파일이 하나도 바뀌지 않는다")
  assert.equal(at.has(".orch/store-gate/folder-move.json") || at.has(".foreman/store-gate/folder-move.json"), false, "진행 기록이 남지 않는다")
}

async function moved(to: "new" | "old" = "new"): Promise<void> {
  const answer = await move(to)
  assert.equal(answer.kind, "done", JSON.stringify(answer))
}

// ---- 폴더의 모양 ----

const SHAPES: [name: string, reason: RegExp, make: () => void][] = [
  ["ORCH_DIR 이 다른 위치를 가리키면", /ORCH_DIR/, () => void (process.env.ORCH_DIR = join(at.top, "elsewhere"))],
  [
    ".orch 가 링크면",
    /링크라/,
    () => {
      renameSync(join(repo, ".orch"), join(at.top, "real-orch"))
      symlinkSync(join(at.top, "real-orch"), join(repo, ".orch"))
    },
  ],
  [".foreman 이 파일이면", /폴더가 아니다/, () => at.put(".foreman", "다른 도구\n")],
  [".foreman 에 추적하지 않는 파일이 있으면", /추적하지 않는 파일/, () => at.put(".foreman/other.log", "다른 도구\n")],
  [
    ".orch 에 추적하는 파일이 있으면",
    /추적 파일 PR 을 기다린다.*overlay\.md/,
    () => {
      at.put(".orch/overlay.md", "설정\n")
      at.track(".orch/overlay.md")
    },
  ],
  [
    "같은 파일이 두 폴더에 있으면",
    /두 폴더에 함께 있다: overlay\.md/,
    () => {
      at.put(".foreman/overlay.md", "설정\n")
      at.track(".foreman/overlay.md")
      at.put(".orch/overlay.md", "옛 설정\n")
    },
  ],
  ["git 명령이 돌면", /git 명령이 돈다/, () => at.put(".git/index.lock", "")],
  [
    "서브모듈이나 --separate-git-dir 저장소라 주 checkout 의 .git 이 파일이면",
    /\.git 이 파일이라/,
    () => {
      at.put(".gitignore", "/.orch/\n")
      renameSync(join(repo, ".git"), join(at.top, "real-git"))
      writeFileSync(join(repo, ".git"), `gitdir: ${join(at.top, "real-git")}\n`)
    },
  ],
  ["git 추적 목록을 읽지 못하면", /추적 목록을 읽지 못했다.*index file corrupt/, () => void (at.listing.broken = true)],
]
for (const [name, reason, make] of SHAPES)
  test(`${name} 이유를 내고 옮기지 않는다`, async () => {
    make()
    await kept(reason)
    assert.equal(at.state.asked, 0, "폴더만 보고 알 수 있으면 worker 목록을 읽지 않는다")
  })

test("상태 파일을 옮기는 일이 끝나지 않았으면 옮기지 않는다", () => {
  at.put(".orch/store-gate/move.json")
  assert.match(at.inGit(() => placeProblem(repo, "new")) ?? "", /상태 파일을 옮기는 일/)
})

test("작업 폴더가 없으면 옮길 것이 없다고 한다", async () => {
  rmSync(join(repo, ".orch"), { recursive: true })
  await kept(/옮길 작업 폴더가 없다/)
})

// ---- 세션, 루프, 명령 ----

const RUNNING: [name: string, reason: RegExp, make: () => void][] = [
  ["프로세스 목록을 읽지 못하면", /프로세스 목록/, () => void (at.state.table = null)],
  ["버전 표시가 없는 세션이 있으면", /모르는 버전의 세션.*pid 101/, () => void (at.state.table = [proc(101, "claude")])],
  [
    "이동을 모르는 버전의 표시가 있는 세션이 있으면",
    /모르는 버전의 세션.*pid 101/,
    () => {
      at.state.table = [proc(101, "codex")]
      at.mark(101)
    },
  ],
  [
    "훅만 새 버전이고 orch 는 옛 버전인 세션이 있으면",
    /모르는 버전의 세션.*pid 101/,
    () => {
      at.state.table = [proc(101, "claude")]
      at.mark(101, "self")
    },
  ],
  [
    "pid 를 물려받은 다른 프로세스의 표시면",
    /모르는 버전의 세션.*pid 101/,
    () => {
      at.state.table = [proc(101, "claude", { started: Date.parse("2026-12-24T02:00:00Z") })]
      at.mark(101, "all")
    },
  ],
  [
    "다른 저장소의 루프가 이동을 아는 표시를 남기지 않았으면",
    /모르는 버전의 루프나 명령.*pid 102/,
    () => void (at.state.table = [proc(102, orch("scripts/loop/orch-loop.ts", "--repo /work/other --foreground"))]),
  ],
  [
    "옛 번들의 명령이 돌면 다른 저장소의 것이어도",
    /모르는 버전의 루프나 명령.*pid 103/,
    () => void (at.state.table = [proc(103, orch("scripts/status/orch-status.ts", "--repo /work/other", "/plugins/fos-skills/0.846.0"))]),
  ],
  ["머지 큐가 돌면", /머지 큐나 마무리/, () => void (at.state.table = [proc(104, orch("scripts/queue/merge_queue.ts", `--repo ${repo} 1`))])],
  ["마무리가 돌면", /PR 7 의 마무리/, () => at.put(".orch/queue/finish-7.pid", `${process.ppid}\n`)],
  ["오래 쥐는 잠금이 있으면", /잠금을 쥔 프로세스/, () => at.put(".orch/state/main-open.lock", `${process.ppid}`)],
  ["--repo 가 이 저장소인 명령이 돌면", /orch 명령이나 훅.*orch-status\.ts, pid 105/, () => void (at.state.table = [proc(105, orch("scripts/status/orch-status.ts", `--repo ${repo}`))])],
  [
    "이 저장소에서 훅이 돌면",
    /orch 명령이나 훅.*pid 106/,
    () => {
      at.state.table = [proc(106, orch("hooks/bash-gate.ts"))]
      at.state.cwds = new Map([[106, repo]])
    },
  ],
  ["어느 저장소의 명령인지 모르면", /orch 명령이나 훅.*pid 107/, () => void (at.state.table = [proc(107, orch("scripts/status/orch-status.ts"))])],
  [
    "명령의 작업 폴더를 읽지 못하면",
    /orch 명령이나 훅.*pid 108/,
    () => {
      at.state.table = [proc(108, orch("scripts/status/orch-status.ts"))]
      at.state.cwds = null
    },
  ],
]
for (const [name, reason, make] of RUNNING)
  test(`${name} 이유를 내고 옮기지 않는다`, async () => {
    make()
    await kept(reason)
  })

test("새 버전 세션, 표시를 남긴 다른 저장소의 루프와 그 자식, 다른 저장소의 명령, 긴 슬롯 대기, 편집기는 이동을 막지 않는다", async () => {
  const other = join(at.top, "other")
  mkdirSync(join(other, ".git"), { recursive: true })
  at.state.table = [
    proc(101, "claude"),
    proc(102, orch("scripts/loop/orch-loop.ts", `--repo ${other} --foreground`)),
    proc(103, orch("scripts/loop/orch-loop.ts", `--repo ${other} --tick --tick-number 1`), { ppid: 102 }),
    proc(104, orch("scripts/status/orch-status.ts", `--repo ${other}`)),
    proc(105, orch("hooks/bash-gate.ts")),
    proc(106, orch("scripts/slot/heavy-slot.ts", "npm test")),
    proc(107, `node /usr/local/bin/tsc.js ${repo}/skills/orch/scripts/lib/paths.ts`),
  ]
  at.state.cwds = new Map([[105, other]])
  at.mark(101, "all")
  at.mark(102, "self")
  await moved()
  assert.equal(
    at.inGit(() => workFolder(repo)),
    ".foreman",
  )
})

test("다른 저장소에서 부른 명령도 --worktree, --spec, 상대 경로의 --repo 가 이 저장소를 가리키면 막고, 상대 경로로 띄운 스크립트도 센다", async () => {
  const other = join(at.top, "other")
  mkdirSync(join(other, ".git"), { recursive: true })
  const tree = join(tempDir("folder-args-"), "a tree")
  assert.equal(at.git.run(["worktree", "add", "-b", "feat/args", tree], { cwd: repo }).code, 0)
  const cases: [command: string, cwd: string][] = [
    [orch("bin/orch.ts", `worker launch --spec /tmp/a.md --worktree ${tree} --watch 0`), other],
    [orch("bin/orch.ts", `worker launch --worktree=path:${tree}`), other],
    [orch("bin/orch.ts", `spec lint --spec ${repo}/.orch/specs/a.md`), other],
    [orch("scripts/status/orch-status.ts", "--repo ../repo"), other],
    [`node skills/orch/scripts/status/orch-status.ts --repo ${repo}`, BUNDLE],
    [orch("bin/orch.ts", "spec lint --spec ../repo/.orch/new.md"), other],
    [`node scripts/status/orch-status.ts --repo ${repo}`, join(BUNDLE, "skills/orch")],
    ["node ./skills/orch/scripts/status/orch-status.ts --repo .", BUNDLE],
  ]
  for (const [command, cwd] of cases.slice(0, -1)) {
    at.state.table = [proc(105, command)]
    at.state.cwds = new Map([[105, cwd]])
    await kept(/orch 명령이나 훅.*pid 105/)
  }
  const [command, cwd] = cases.at(-1)!
  at.state.table = [proc(105, command)]
  at.state.cwds = null
  await kept(/pid 105/)
  at.state.cwds = new Map([[105, other]])
  await kept(/모르는 버전의 루프나 명령.*pid 105/)
  at.state.cwds = new Map([[105, cwd]])
  await moved()
})

test("git 저장소가 아닌 홈을 옮길 때도, 다른 저장소에서 홈의 작업 폴더 안 파일을 인자로 준 명령이 돌면 막는다", async () => {
  const home = join(at.top, "home")
  mkdirSync(join(home, ".orch/specs"), { recursive: true })
  writeFileSync(join(home, ".orch/board.json"), "{}")
  const other = join(at.top, "other")
  mkdirSync(join(other, ".git"), { recursive: true })
  at.state.table = [proc(105, orch("bin/orch.ts", `spec lint --spec ${home}/.orch/specs/a.md`))]
  at.state.cwds = new Map([[105, other]])
  const answer = await at.inGit(() => moveFolderWhenIdle(home, "new", at.looks))
  assert.match((answer as { reason?: string }).reason ?? "", /pid 105/)
  at.state.table = []
  assert.equal((await at.inGit(() => moveFolderWhenIdle(home, "new", at.looks))).kind, "done")
})

test("도는 사이 작업 폴더가 지워진 명령은 어느 저장소의 것인지 몰라 막는다", async () => {
  at.state.cwds = new Map([[105, join(at.top, "gone")]])
  for (const args of ["", "--repo ."]) {
    at.state.table = [proc(105, orch("scripts/status/orch-status.ts", args))]
    await kept(/orch 명령이나 훅.*pid 105/)
  }
})

test("다른 작업 폴더 안에 둔 저장소도 거기서 도는 명령과 그 안의 경로를 받은 명령이 있으면 막는다", async () => {
  const nested = join(at.top, "home/.orch/clones/lib")
  mkdirSync(join(at.top, "home/.orch/clones"), { recursive: true })
  renameSync(repo, nested)
  assert.equal(at.git.run(["init"], { cwd: nested }).code, 0)
  const other = join(at.top, "other")
  mkdirSync(join(other, ".git"), { recursive: true })
  const cases: [string, string][] = [
    ["", nested],
    ["--repo .", nested],
    [`--spec ${nested}/.orch/specs/a.md`, other],
  ]
  for (const [args, cwd] of cases) {
    at.state.table = [proc(105, orch("scripts/status/orch-status.ts", args))]
    at.state.cwds = new Map([[105, cwd]])
    const answer = await at.inGit(() => moveFolderWhenIdle(nested, "new", at.looks))
    assert.match((answer as { reason?: string }).reason ?? "", /pid 105/, args)
  }
})

test("작업 폴더를 읽지 못한 프로세스가 skills/orch 안에서 띄운 스크립트일 수 있으면 막고, 다른 상대 경로 스크립트는 막지 않는다", async () => {
  at.state.cwds = null
  for (const script of ["scripts/status/orch-status.ts", "status/orch-status.ts", "../bin/orch.ts", "orch.ts", "wait-important.ts", "orch-dashboard.ts", "dashboard/orch-dashboard.ts"]) {
    at.state.table = [proc(105, `node ${script} --repo ${repo}`)]
    await kept(/pid 105/)
  }
  at.state.table = ["scripts/build-site.ts", "index.ts", "worker.ts", "config.ts", "cli.ts", "setup.ts", "shared.ts"].map((file, n) => proc(105 + n, `node ${file}`))
  await moved()
})

test("부른 명령과 그 부모는 도는 명령으로 세지 않고, 부모의 다른 자식은 센다", async () => {
  at.state.table = [proc(200, orch("bin/orch.ts", "paths folder try")), proc(process.pid, orch("scripts/paths/orch_paths.ts", "folder try"), { ppid: 200 })]
  at.state.table.push(proc(201, orch("hooks/bash-gate.ts"), { ppid: 200 }))
  await kept(/pid 201\)/)
  at.state.table.pop()
  await moved()
})

test("ignore-session 으로 뺀 세션은 막지 않고, 같은 pid 를 다른 프로세스가 받으면 다시 막는다", async () => {
  const session = proc(101, "claude")
  at.state.table = [session]
  assert.equal(ignoreSession(999, at.state.table), false)
  assert.equal(ignoreSession(101, at.state.table), true)
  at.state.table = [{ ...session, started: session.started! + 60_000 }]
  await kept(/pid 101/)
  at.state.table = [session]
  await moved()
})

test("orch 스크립트를 인자로 받은 다른 명령과 테스트 실행은 orch 명령으로 보지 않는다", () => {
  assert.equal(orchRun("node --disable-warning=ExperimentalWarning /My Plugins/x/skills/orch/bin/orch.ts board show")?.bundle, "/My Plugins/x")
  assert.equal(orchRun("vim /x/skills/orch/bin/orch.ts"), null)
  assert.equal(orchRun("node /x/oxlint.js /x/skills/orch/bin/orch.ts"), null)
  assert.equal(orchRun("node --test /x/skills/orch/scripts/lib/paths.spec.ts"), null)
})

// ---- worker ----

test("이 저장소의 살아 있는 worker 가 있으면 옮기지 않고, 다른 저장소의 worker 와 끝난 worker 는 막지 않는다", async () => {
  at.state.workers = [worktreeRow(repo)]
  await kept(/worker 가 일한다\(ctx_1\)/)
  const other = join(at.top, "other")
  mkdirSync(join(other, ".git"), { recursive: true })
  at.state.workers = [worktreeRow(other), { ...worktreeRow(repo, "ctx_2"), dispatchStatus: "completed", workerState: "succeeded" }]
  await moved()
})

test("워크트리를 알 수 없는 worker 도 이 저장소가 띄운 기록이 있으면 옮기지 않는다", async () => {
  at.put(".orch/state/launched-workers/ctx_9.json", JSON.stringify({ dispatch: "ctx_9", worktree: join(at.top, "gone"), spec: "/x.md" }))
  at.state.workers = [live({ dispatchId: "ctx_9" })]
  await kept(/worker 가 일한다\(ctx_9\)/)
})

test("worker 목록을 읽지 못하면 옮기지 않는다", async () => {
  at.looks.workers = () => Promise.reject(new LookupError("Orca 가 답하지 않는다"))
  await kept(/worker 목록을 읽지 못했다: Orca 가 답하지 않는다/)
})

test("worker 목록을 읽은 뒤 worker 를 띄웠거나 옛 버전 세션이 열렸으면, 진행 기록을 쓴 뒤 다시 보고 물러난다", async () => {
  const { workers } = at.looks
  at.looks.workers = async () => {
    at.state.table = [proc(101, "claude")]
    return workers()
  }
  await kept(/모르는 버전의 세션/)
  at.state.table = []
  at.looks.workers = async () => {
    at.put(".orch/state/launched-workers/ctx_5.json", "{}")
    return []
  }
  const answer = await move()
  assert.deepEqual(answer, { kind: "deferred", reason: "그사이 worker 를 띄웠다" })
  assert.equal(at.has(".orch/board.json"), true)
})

test("worker 목록을 읽은 뒤 git 추적 목록을 읽지 못하게 되면 옮기기와 되돌리기 모두 물러난다", async () => {
  at.put(".foreman/overlay.md", "설정\n")
  at.track(".foreman/overlay.md")
  const { workers } = at.looks
  const breaking = async () => {
    at.listing.broken = true
    return workers()
  }
  for (const to of ["new", "old"] as const) {
    at.looks.workers = breaking
    await kept(/추적 목록을 읽지 못했다/, to)
    await kept(/추적 목록을 읽지 못했다/, to)
    at.listing.broken = false
    at.looks.workers = workers
    await moved(to)
  }
  assert.equal(at.has(".foreman/overlay.md"), true, "추적 파일은 받은 자리에 있다")
})

// ---- 되돌리기 ----

test("되돌릴 때는 세션 버전과 추적 파일을 보지 않고, worker 와 머지 큐와 마무리가 돌면 거절한다", async () => {
  at.put(".foreman/overlay.md", "설정\n")
  at.track(".foreman/overlay.md")
  await moved()
  at.state.workers = [worktreeRow(repo)]
  await kept(/worker 가 일한다/, "old")
  at.state.workers = []
  at.state.table = [proc(104, orch("scripts/queue/merge_queue.ts", `--repo ${repo} 1`))]
  await kept(/머지 큐나 마무리/, "old")
  at.state.table = []
  at.put(".foreman/queue/finish-7.pid", `${process.ppid}\n`)
  await kept(/PR 7 의 마무리/, "old")
  rmSync(join(repo, ".foreman/queue"), { recursive: true })
  at.state.table = [proc(101, "claude")]
  await moved("old")
  assert.equal(at.has(".foreman/overlay.md"), true, "추적 파일은 받은 브랜치의 자리에 둔다")
})

test("옛 브랜치를 꺼내 .orch 가 폴더면 되돌리지 않는다", async () => {
  await moved()
  rmSync(join(repo, ".orch"))
  at.put(".orch/overlay.md", "옛 브랜치의 설정\n")
  at.track(".orch/overlay.md")
  await kept(/옛 브랜치를 꺼내/, "old")
})

// ---- 워크트리 ----

function worktree(name: string): string {
  const top = join(tempDir("folder-tree-"), name)
  assert.equal(at.git.run(["worktree", "add", "-b", name, top], { cwd: repo }).code, 0)
  mkdirSync(join(top, ".orch/worker-specs/x"), { recursive: true })
  writeFileSync(join(top, ".orch/worker-specs/x/a.md"), "지시서\n")
  return top
}

test("워크트리는 거기서 일하는 worker 가 없을 때만 옮기고, 자리를 모르는 worker 가 있으면 하나도 옮기지 않는다", async () => {
  const [busy, free] = [worktree("busy"), worktree("free")]
  const parts = () => at.inGit(() => moveWorktreesWhenIdle(repo, at.looks))
  assert.deepEqual(await parts(), { moved: [], reason: null }, "옮긴 적이 없는 저장소는 보지 않는다")
  assert.equal(at.state.asked, 0)
  await moved()
  at.state.workers = [worktreeRow(busy), live({ dispatchId: "ctx_7", resource: { worktreeId: `id::${repo}` } })]
  assert.deepEqual(await parts(), { moved: [free], reason: null })
  assert.deepEqual(
    at.inGit(() => worktreesLeft(repo)),
    [busy],
  )
  at.put(".foreman/state/launched-workers/ctx_8.json", "{}")
  at.state.workers = [live({ dispatchId: "ctx_8" })]
  const waiting = await parts()
  assert.deepEqual([waiting.moved, /ctx_8/.test(waiting.reason ?? "")], [[], true])
  at.state.workers = []
  at.state.table = [proc(105, orch("scripts/worker/launch-worker.ts", `--repo ${repo}`))]
  assert.match((await parts()).reason ?? "", /launch-worker\.ts/, "띄우는 중이면 기다린다")
  at.state.table = []
  assert.deepEqual(await parts(), { moved: [busy], reason: null })
})

test("표지 파일은 이동이 끝난 뒤에만 있다", async () => {
  await moved()
  assert.equal(at.files()[".orch"], FOLDER_MARKER_TEXT)
})
