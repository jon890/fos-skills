// 조건이 찬 남김 표시를 정리(--orphans)가 푸는지, 관리 기록이 지금 잠금의 것일 때만 푸는지, 풀리지 않는 표시를 한 번만 알리는지 본다.
// 조건의 판정은 lib/cleanup/keep-until.spec.ts 가 본다.
// 실제 Orca, GitHub 와 워크트리는 건드리지 않는다.

import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { beforeEach, describe } from "node:test"
import { fileURLToPath } from "node:url"
import { test } from "../../../tests/helpers/repo-path-test.ts"
import {
  atTerminalList,
  callIn,
  deadTab,
  exists,
  finishedVerify,
  fx,
  git,
  gone,
  has,
  hook,
  idleShell,
  inWorld,
  lacks,
  runSweep,
  save,
  squashMerge,
  sweepCalls,
  worktree,
} from "../../../tests/fixtures/cleanup-sweep.ts"
import { orphanGit, type OrphanGit } from "../../../tests/fixtures/orphan-git.ts"
import { ageOrphans, ageTemps, answerNotPushed, commitIn, onRemover, plainTemp, recordTemp } from "../../../tests/fixtures/temp-worktrees.ts"
import { KEEP_FILE, recordKeep } from "../../lib/cleanup/keep-records.ts"
import { lockText, MARK_NOTICE_MS } from "../../lib/cleanup/keep-until.ts"
import { sendTempNotice } from "../../lib/cleanup/orphan-notice.ts"
import { GRACE_MS, loadOrphans, saveEntries } from "../../lib/cleanup/orphan-record.ts"
import { dedicatedFolder } from "../../lib/cleanup/orphan-repos.ts"
import { noticeNext } from "../../lib/help/notices.ts"
import { releaseMarks } from "./keep-marks.ts"
import { sweepLine } from "./output.ts"
import { stateFile } from "../../lib/state-layout.ts"
import { withProbe, type Probe } from "../../lib/distribution/multi-mac-policy.ts"

const KEEP = fileURLToPath(new URL("../keep-worktree.ts", import.meta.url))
let world: OrphanGit

beforeEach(() => {
  world = orphanGit(fx.git)
  fx.wts = dedicatedFolder(fx.repo)
  fx.answers.set(join(fx.bin, "docker"), () => ({ code: 0, stdout: "", stderr: "", timedOut: false }))
  fx.prViews["12"] = { state: "OPEN" }
  origin = "https://github.example/owner/repo.git"
})

// origin 의 주소. 정리가 이유에 적힌 PR 의 저장소를 이것으로 정한다. ssh 설정의 별칭은 github.example 이다
let origin = ""

const probe: Probe = (command, args) =>
  command === "ssh" ? { status: 0, stdout: `hostname ${args[1] === "work-alias" ? "github.example" : args[1]}\n` } : { status: origin ? 0 : 2, stdout: `${origin}\n` }

const judge = (...args: string[]) => withProbe(probe, () => runSweep(["--orphans", "--apply", ...args]))
const saved = () => inWorld(() => loadOrphans(fx.repo))

const history = (): Record<string, unknown>[] =>
  inWorld(() => stateFile(fx.repo, "orphan-history.jsonl").read((path) => (existsSync(path) ? readFileSync(path, "utf8") : "")))
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))

async function keep(path: string, ...args: string[]): Promise<void> {
  save()
  const done = await callIn(KEEP, ["--repo", fx.repo, path, "--reason", "다시 볼 것", ...args])
  assert.equal(done.status, 0, done.stderr)
}

const lock = (path: string, reason: string) => assert.equal(fx.git.run(["-C", fx.repo, "worktree", "lock", "--reason", reason, path]).code, 0)
const unlock = (path: string) => assert.equal(fx.git.run(["-C", fx.repo, "worktree", "unlock", path]).code, 0)
// 등록 자리(.git/worktrees/<이름>)의 파일
const placeFile = (path: string, name: string) => join(readFileSync(join(path, ".git"), "utf8").trim().replace("gitdir: ", ""), name)

// 앞서 표시했고 이제 시각이 지난 것. 지난 시각으로는 명령이 표시하지 않아 명령이 남기는 잠금과 기록을 직접 둔다
function keepPast(path: string): void {
  const until = { at: "2026-01-02 03:04" }
  lock(path, lockText("a", until))
  inWorld(() => recordKeep(fx.repo, path, "a", until))
}

// 기준에 이미 들어간 워크트리. 표시가 없으면 스스로 지울 대상이다
const spent = (name: string) => worktree(name, { commits: 0 })

async function notices(now = Date.now()): Promise<string[]> {
  const texts: string[] = []
  await inWorld(() => sendTempNotice(fx.repo, "run_main", now, (_kind, _pr, text) => void texts.push(text)))
  return texts
}

function ageMarks(): void {
  inWorld(() => {
    const { entries, marks } = loadOrphans(fx.repo)
    const since = new Date(Date.now() - MARK_NOTICE_MS - 1000).toISOString()
    saveEntries(fx.repo, entries, { marks: Object.fromEntries(Object.entries(marks!).map(([path, mark]) => [path, { ...mark, since }])) })
  })
}

describe("조건이 찬 남김 표시", () => {
  test("PR 이 머지되어 표시가 풀린 작업에 남은 것이 없으면 곧바로 지울 예정으로 적고 다음 차례에 지운다", async () => {
    const path = spent("held")
    await judge()
    ageOrphans()
    await judge()
    assert.ok(saved().entries[path].would_delete_at, "표시하기 전에 지울 예정이던 것")
    await keep(path, "--until", "PR #12 머지")
    lacks(await judge(), "남김 표시 풂")
    assert.ok(world.locks.has(path), "열린 PR 이면 기다린다")

    fx.prViews["12"] = { state: "MERGED" }
    const out = await judge()
    has(out, `남김 표시 풂 ${path}: PR #12 머지`)
    assert.ok(!world.locks.has(path))
    assert.equal(saved().entries[path], undefined, "앞의 처음 본 시각과 지울 예정이 남지 않는다")
    assert.equal(saved().marks, undefined)
    const row = history().at(-1)!
    assert.deepEqual([row.event, row.key, row.branch, row.reason], ["unmarked", path, "held", "남김 표시의 조건이 찼다: PR #12 머지"])

    await judge()
    exists(path, "푼 다음 차례")
    const entry = saved().entries[path]
    assert.ok(entry.would_delete_at)
    assert.ok(Date.now() - Date.parse(entry.first_seen!) < GRACE_MS)
    gone(path, await judge())
  })

  // 표시를 푼 때를 하루 앞으로 당긴다
  function ageReleased(): void {
    inWorld(() => {
      const { entries, released } = loadOrphans(fx.repo)
      const past = new Date(Date.now() - GRACE_MS - 1000).toISOString()
      saveEntries(fx.repo, entries, { released: Object.fromEntries(Object.keys(released!).map((path) => [path, past])) })
    })
  }

  // 띄우기 기록이 있고 자기 PR 이 머지된 워크트리. 표시가 없으면 유예 없이 지운다
  async function mergedWorker(name: string): Promise<string> {
    const path = worktree(name)
    await keep(path, "--until", "PR #12 머지")
    squashMerge(name, path)
    fx.prViews["12"] = { state: "MERGED" }
    has(await judge(), `남김 표시 풂 ${path}`)
    return path
  }

  test("PR 이 머지된 worker 의 워크트리도 표시가 풀리면 바로 지우지 않고 하루를 기다린다", async () => {
    const path = await mergedWorker("worker")
    // 사용자가 그 worker 의 터미널을 쓰고 있다
    fx.workers = [
      {
        dispatchId: "ctx_s",
        dispatchStatus: "completed",
        workerState: "succeeded",
        agentTerminalHandle: "term_s",
        resource: { worktreeId: `x::${path}`, terminalHandle: "term_s", ownershipState: "owned" },
      },
    ]
    fx.terminals = [{ handle: "term_s", worktreePath: path, lastOutputAt: Date.now() }]
    const out = await judge("--run", "run_x")
    exists(path, out)
    has(out, `남김 ${path}: 남김 표시가 풀린 지 하루가 지나지 않았다`)
    assert.deepEqual([...sweepCalls("terminal close"), ...sweepCalls("worker-release")], [], "하루 동안 터미널도 dispatch 도 그대로 둔다")
    ageReleased()
    fx.terminals = []
    gone(path, await judge("--run", "run_x"))
    await judge()
    assert.equal(saved().released, undefined)
  })

  test("기준 브랜치에 있고 남은 작업과 사용자가 없는 검증 워크트리는 표시가 풀리면 하루를 기다리지 않는다", async () => {
    const path = finishedVerify(join(fx.wts, "check"))
    keepPast(path)
    has(await judge(), `남김 표시 풂 ${path}`)
    gone(path, await judge())
  })

  test("사람이 지목하면 하루가 지나기 전에도 지운다", async () => {
    const path = await mergedWorker("picked")
    gone(path, await judge("--remove-kept", path))
  })

  test("끝나는 조건이 찬 임시 워크트리라도 기준 브랜치 밖에 있으면 표시가 풀린 뒤 하루를 기다린다", async () => {
    answerNotPushed()
    const path = plainTemp(join(fx.wts, "temp-a"))
    const sha = commitIn(path)
    git("-C", fx.repo, "push", "origin", `${sha}:refs/heads/backup`)
    recordTemp(path)
    fx.prViews["7"] = { state: "MERGED" }
    keepPast(path)
    has(await judge(), `남김 표시 풂 ${path}`)
    for (let i = 0; i < 3; i++) await judge()
    exists(path, "유예 안")
    assert.equal(saved().entries[path].would_delete_at, undefined)
    ageTemps()
    await judge()
    gone(path, await judge())
  })

  for (const [reason, change] of [
    ["추적 파일에 커밋하지 않은 변경이 있으면", (path: string) => writeFileSync(join(path, "tracked.txt"), "고친 내용")],
    ["추적하지 않는 파일이 있으면", (path: string) => writeFileSync(join(path, "draft.txt"), "남길 초안")],
    ["기준 어디에도 없는 커밋이 있으면", (path: string) => commitIn(path)],
    ["셸이 끝났어도 터미널이 남아 있으면", (path: string) => (fx.terminals = [deadTab(path, "term_released")])],
    ["경로를 쓰는 프로세스가 있으면", (path: string) => (fx.processes = [{ pid: 972, cwd: path, command: "node server.js" }])],
  ] as const) {
    test(`${reason} 표시가 풀려도 유예 전에 지울 예정으로 적지 않는다`, async () => {
      commitIn(fx.repo, "tracked.txt")
      git("-C", fx.repo, "push", "origin", "main")
      const path = spent("release-check")
      keepPast(path)
      has(await judge(), `남김 표시 풂 ${path}`)
      change(path)
      exists(path, await judge())
      exists(path, await judge())
      assert.equal(saved().entries[path].would_delete_at, undefined)
    })
  }

  test("유예 없이 지울 예정으로 적은 뒤 터미널이 다시 생기면 예정 표시를 거둔다", async () => {
    const path = spent("new-terminal")
    keepPast(path)
    await judge()
    await judge()
    assert.ok(saved().entries[path].would_delete_at)
    fx.terminals = [deadTab(path, "term_reopened")]
    exists(path, await judge())
    assert.equal(saved().entries[path].would_delete_at, undefined)
  })

  test("유예를 건너뛴 삭제의 마지막 확인에 새 터미널이 나타나면 닫지 않고 워크트리를 남긴다", async () => {
    const path = spent("late-terminal")
    keepPast(path)
    await judge()
    await judge()
    assert.ok(saved().entries[path].would_delete_at)
    hook("before-cleanup", 0)
    const file = [...fx.hooks.keys()].at(-1)!
    let afterHook = false
    fx.hooks.set(file, () => {
      afterHook = true
      return { code: 0 }
    })
    let reads = 0
    atTerminalList(
      () => afterHook && ++reads === 2,
      (state) => {
        state.terminals.push(deadTab(path, "term_late"))
      },
    )
    const out = await judge()
    exists(path, out)
    has(out, "남김 표시가 풀린 지 하루가 지나지 않았다")
    assert.deepEqual(sweepCalls("terminal close"), [])
  })

  for (const scenario of ["반납 뒤 열린 빈 터미널", "반납 뒤 생긴 프로세스", "삭제 명령이 시작된 뒤 열린 터미널"] as const) {
    test(`머지된 작업의 유예를 건너뛴 뒤 사용 중이면 워크트리를 남긴다 (${scenario})`, async () => {
      const path = spent("released-worker")
      squashMerge("released-worker", path)
      inWorld(() => saveEntries(fx.repo, {}, { released: { [path]: new Date().toISOString() } }))
      fx.workers = [{ dispatchId: "ctx_released", workerState: "succeeded", dispatchStatus: "completed", resource: { worktreeId: `x::${path}`, releaseState: "retained" } }]
      fx.runs = { run_x: fx.workers }
      const shell = idleShell(path, "term_released")
      if (scenario === "반납 뒤 열린 빈 터미널") {
        fx.spawnOnRelease = shell
      } else if (scenario === "반납 뒤 생긴 프로세스") {
        fx.answers.set(join(fx.bin, "orca"), (args) => {
          if (args[1] === "worker-release") {
            const file = join(fx.tmp, "state.json")
            const state = JSON.parse(readFileSync(file, "utf8"))
            state.processes.push({ pid: 502, cwd: path, command: "node server.js" })
            writeFileSync(file, JSON.stringify(state))
          }
          return null
        })
      } else {
        onRemover(path, () => {
          fx.terminals = [{ handle: shell.handle, worktreePath: path }]
          fx.processes = shell.processes
        })
      }
      const out = await judge("--run", "run_x", "--kill-holders")
      exists(path, out)
      assert.deepEqual(sweepCalls("terminal close"), [])
      assert.deepEqual(sweepCalls("kill"), [])
    })
  }

  for (const [kind, worker] of [
    ["compose 컨테이너", true],
    ["마운트만 한 컨테이너", true],
    ["무시 파일", true],
    ["compose 컨테이너", false],
    ["마운트만 한 컨테이너", false],
  ] as const) {
    test(`유예를 건너뛴 ${worker ? "머지된" : "주인 없는"} 워크트리의 삭제 명령이 시작된 뒤 생긴 ${kind} 때문에 남긴다`, async () => {
      const path = spent("late-use")
      if (worker) {
        squashMerge("late-use", path)
        fx.workers = [{ dispatchId: "ctx_released", workerState: "succeeded", dispatchStatus: "completed", resource: { worktreeId: `x::${path}` } }]
        fx.runs = { run_x: fx.workers }
      }
      inWorld(() => saveEntries(fx.repo, {}, { released: { [path]: new Date().toISOString() } }))
      const args = worker ? ["--run", "run_x"] : []
      if (!worker) {
        exists(path, await judge(...args))
        assert.ok(saved().entries[path].would_delete_at)
      }

      if (kind === "무시 파일") writeFileSync(join(fx.repo, ".git", "info", "exclude"), "data/\n")
      let active = false
      const dockerCalls: string[][] = []
      fx.answers.set(join(fx.bin, "docker"), (argv) => {
        dockerCalls.push(argv)
        const labels = kind === "compose 컨테이너" ? { "com.docker.compose.project.working_dir": path } : {}
        const mounts = kind === "마운트만 한 컨테이너" ? [{ Type: "bind", Source: path }] : []
        const row = { Id: "new", Name: "/new", State: { Running: true }, Config: { Labels: labels }, Mounts: mounts }
        const stdout = active && argv[0] === "ps" ? "new\n" : argv[1] === "inspect" ? JSON.stringify([row]) : ""
        return { code: 0, stdout, stderr: "", timedOut: false }
      })
      const opened = onRemover(path, () => {
        if (kind === "무시 파일") {
          mkdirSync(join(path, "data"))
          writeFileSync(join(path, "data", "result.csv"), "남길 결과\n")
        } else active = true
      })
      const out = await judge(...args)
      assert.ok(opened(), out)
      exists(path, out)
      has(out, kind === "무시 파일" ? "남길 무시 파일이 있다" : "Docker 컨테이너 new 가 경로를 쓴다")
      assert.ok(dockerCalls.every((argv) => argv[0] !== "rm"))
    })
  }

  for (const worker of [true, false]) {
    test(`유예를 건너뛴 ${worker ? "머지된" : "주인 없는"} 워크트리의 마지막 확인 뒤 시작한 컨테이너와 볼륨을 남긴다`, async () => {
      const path = spent("late-container")
      if (worker) {
        squashMerge("late-container", path)
        fx.workers = [{ dispatchId: "ctx_released", workerState: "succeeded", dispatchStatus: "completed", resource: { worktreeId: `x::${path}` } }]
        fx.runs = { run_x: fx.workers }
      }
      inWorld(() => saveEntries(fx.repo, {}, { released: { [path]: new Date().toISOString() } }))
      const args = worker ? ["--run", "run_x"] : []
      if (!worker) {
        await judge(...args)
        assert.ok(saved().entries[path].would_delete_at)
      }
      let active = false
      const gitRun = fx.git.run.bind(fx.git)
      fx.git.run = (argv, call) => {
        const done = gitRun(argv, call)
        if (argv.includes("worktree") && argv.includes("remove") && argv.includes(path) && done.code === 0) active = true
        return done
      }
      const dockerCalls: string[][] = []
      fx.answers.set(join(fx.bin, "docker"), (argv) => {
        dockerCalls.push(argv)
        const row = { Id: "new", Name: "/new", State: { Running: true }, Config: { Labels: { "com.docker.compose.project.working_dir": path } } }
        const stdout = active && argv[0] === "ps" ? "new\n" : argv[1] === "inspect" ? JSON.stringify([row]) : ""
        return { code: 0, stdout, stderr: "", timedOut: false }
      })
      const out = await judge(...args)
      gone(path, out)
      assert.ok(active)
      assert.ok(
        dockerCalls.every((argv) => argv[0] !== "rm"),
        dockerCalls.map((argv) => argv.join(" ")).join("\n"),
      )
      has(out, "Docker 컨테이너 new 가 경로를 쓴다")
    })
  }

  test("다시 표시하면 푼 기록을 지운다", async () => {
    const path = await mergedWorker("again")
    assert.ok(saved().released![path])
    lock(path, "이번에는 직접 푼다")
    await judge()
    assert.equal(saved().released, undefined)
  })

  test("정한 시각이 지나면 GitHub 를 부르지 않고 푼다", async () => {
    const path = spent("dated")
    keepPast(path)
    has(await judge(), `남김 표시 풂 ${path}: 2026-01-02 03:04`)
    assert.ok(!world.locks.has(path))
  })

  test("푼 것을 다음 하루 알림에 한 번 적는다", async () => {
    const path = spent("told")
    keepPast(path)
    await judge()
    const [text, ...more] = await notices()
    assert.equal(more.length, 0)
    has(text, `- ${path}: 2026-01-02 03:04 (표시한 이유: a)`)
    assert.deepEqual(await notices(Date.now() + GRACE_MS + 1000), [])
  })

  test("미리 보기는 풀지도 적지도 않는다", async () => {
    const path = spent("dry")
    keepPast(path)
    has(await runSweep(["--orphans"]), `남김 표시를 풀 것 ${path}: 2026-01-02 03:04`)
    assert.ok(world.locks.has(path))
    assert.deepEqual(saved(), { entries: {} })
  })

  // 정리가 released 를 저장한 뒤 처음 부르는 git 앞에 act 를 끼워 넣는다
  function onReleaseSaved(path: string, act: () => void): void {
    const run = fx.git.run
    let done = false
    let reading = false
    fx.git.run = (args, call) => {
      if (!done && !reading) {
        // 기록을 읽는 데도 git 을 부를 수 있다
        reading = true
        done = saved().released?.[path] !== undefined
        reading = false
        if (done) act()
      }
      return run.call(fx.git, args, call)
    }
  }

  for (const [name, reason] of [
    ["다른 이유로", "사람이 새로 적은 이유"],
    ["같은 이유로", "다시 볼 것 [orch-until: PR #12 머지]"],
  ])
    test(`유예를 저장하는 사이 사람이 ${name} 다시 표시했으면 풀지 않는다`, async () => {
      const path = spent("raced")
      await keep(path, "--until", "PR #12 머지")
      fx.prViews["12"] = { state: "MERGED" }
      onReleaseSaved(path, () => {
        unlock(path)
        lock(path, reason)
      })
      has(await judge(), `남김 표시를 풀지 않는다 ${path}: 확인하는 사이 표시가 바뀌었다`)
      assert.equal(world.locks.get(path), reason)
      lacks(await judge(), "남김 표시 풂")
      assert.equal(saved().released, undefined)
      assert.ok(saved().marks![path].stuck, "새로 건 표시는 조건 없는 표시다")
    })

  test("유예를 저장하는 사이 폴더가 사라졌으면 풀지 않는다", async () => {
    const path = spent("moved")
    keepPast(path)
    onReleaseSaved(path, () => renameSync(path, `${path}-away`))
    has(await judge(), `남김 표시를 풀지 않는다 ${path}: 확인하는 사이 폴더나 그 안의 .git 이 사라졌다`)
    assert.ok(world.locks.has(path))
  })

  test("PR 을 묻는 데 걸린 시간만큼 유예가 짧아지지 않는다", async () => {
    const path = spent("slow")
    keepPast(path)
    const start = Date.now()
    // now 는 조회를 시작한 때다. 조회에 2분이 걸렸다
    inWorld(() => releaseMarks(fx.repo, {}, true, () => {}, start - 120_000))
    assert.ok(Date.parse(saved().released![path]) >= start, saved().released![path])
  })

  test("지울 예정인 것을 판정한 뒤 표시했다가 바로 조건이 차도, 앞의 유예로 지우지 않는다", async () => {
    const path = spent("late")
    await judge()
    ageOrphans()
    await judge()
    // 판정은 워크트리 목록 다음에 브랜치 목록을 읽는다. 그 뒤의 표시는 판정이 보지 못한다
    const run = fx.git.run
    let marked = false
    fx.git.run = (args, call) => {
      if (!marked && args.includes("refs/heads") && args.includes("for-each-ref")) {
        marked = true
        keepPast(path)
      }
      return run.call(fx.git, args, call)
    }
    const out = await judge()
    has(out, `남김 표시 풂 ${path}`)
    exists(path, out)
    assert.equal(saved().entries[path], undefined)
  })

  test("PR 이 닫히기만 했거나 조회에 실패하면 풀지 않는다", async () => {
    const path = spent("closed")
    await keep(path, "--until", "PR #12 머지")
    delete fx.prViews["12"]
    await judge()
    assert.ok(world.locks.has(path), "읽지 못한 PR")
    assert.equal(saved().marks![path].stuck, undefined, "읽지 못한 것은 닫힌 것으로 적지 않는다")
    fx.prViews["12"] = { state: "CLOSED" }
    await judge()
    assert.ok(world.locks.has(path), "닫힌 PR")
    ageMarks()
    const [text] = await notices()
    has(text, `- ${path}: 다시 볼 것 [orch-until: PR #12 머지]`)
    has(text, "PR #12 이 머지하지 않고 닫혔다")
  })

  test("다른 도구가 건 lock 은 조건처럼 읽히는 글이 있어도 그대로 둔다", async () => {
    const locks = { tool: "PR #12 머지", dated: "2026-01-02 03:04", empty: "" }
    fx.prViews["12"] = { state: "MERGED" }
    const paths = Object.entries(locks).map(([name, reason]) => {
      const path = spent(name)
      lock(path, reason)
      return path
    })
    lacks(await judge(), "남김 표시 풂")
    assert.deepEqual(
      paths.map((path) => world.locks.get(path)),
      Object.values(locks),
    )
  })

  // 관리 기록이 지금 잠금의 것이 아니면 조건 없는 표시다
  const strangers: [string, (path: string) => void][] = [
    ["이유 글에 꼬리표만 있다", (path) => lock(path, "review copy [orch-until: PR #12 머지]")],
    [
      "풀고 같은 이유로 다시 걸었다",
      (path) => {
        const reason = world.locks.get(path)!
        unlock(path)
        lock(path, reason)
      },
    ],
    ["기록이 깨졌다", (path) => writeFileSync(placeFile(path, KEEP_FILE), "{")],
    ["기록이 다른 워크트리의 것이다", (path) => writeFileSync(placeFile(path, KEEP_FILE), readFileSync(placeFile(path, KEEP_FILE), "utf8").replace(path, `${path}-b`))],
  ]
  for (const [name, change] of strangers)
    test(`조건이 차도 풀지 않고 오래되면 알린다: ${name}`, async () => {
      const path = spent("stranger")
      if (name !== strangers[0][0]) await keep(path, "--until", "PR #12 머지")
      change(path)
      fx.prViews["12"] = { state: "MERGED" }
      lacks(await judge(), "남김 표시 풂")
      assert.ok(world.locks.has(path))
      ageMarks()
      has((await notices())[0], "이유에 적힌 조건의 관리 기록이 없거나 지금 표시의 것이 아니다")
    })

  for (const [name, breakRead] of [
    ["잠금 파일", (path: string) => rmSync(placeFile(path, "locked"))],
    // 폴더를 읽으려 하면 ENOENT 가 아닌 오류가 난다
    ["기록 파일", (path: string) => (rmSync(placeFile(path, KEEP_FILE)), mkdirSync(placeFile(path, KEEP_FILE)))],
  ] as const)
    test(`${name}을 읽지 못한 차례에는 풀지도 알리지도 않는다`, async () => {
      const path = spent("unread")
      keepPast(path)
      breakRead(path)
      lacks(await judge(), "남김 표시 풂")
      assert.ok(world.locks.has(path))
      assert.equal(saved().marks![path].stuck, undefined)
      ageMarks()
      assert.deepEqual(await notices(), [])
    })

  for (const [name, emptied] of [
    ["폴더가", false],
    ["빈 폴더만 남고 .git 이", true],
  ] as const)
    test(`${name} 보이지 않는 워크트리는 조건이 차도 풀지 않고 오래되면 알린다. 돌아오면 푼다`, async () => {
      const path = spent("unplugged")
      keepPast(path)
      renameSync(path, `${path}-away`)
      if (emptied) mkdirSync(path)
      lacks(await judge(), "남김 표시 풂")
      assert.ok(world.locks.has(path))
      ageMarks()
      has((await notices())[0], "조건은 찼지만(2026-01-02 03:04) 폴더나 그 안의 .git 이 없어 풀지 않았다")
      if (emptied) rmdirSync(path)
      renameSync(`${path}-away`, path)
      has(await judge(), `남김 표시 풂 ${path}`)
    })

  test("PR 의 상태는 표시할 때 확인한 저장소에서만 읽는다", async () => {
    const path = spent("elsewhere")
    // 표시할 때는 first/repo 가 답했고, 이번 정리는 owner/repo 의 #1 이 머지된 것을 이미 읽는다
    fx.prViews["1"] = { state: "OPEN", url: "https://github.example/first/repo/pull/1" }
    await keep(path, "--until", "PR #1 머지")
    fx.prs.elsewhere = ["MERGED", ""]
    spent("known")
    fx.prs.known = ["MERGED", ""]
    rmSync(fx.logFile, { force: true })
    lacks(await judge(), "남김 표시 풂")
    assert.ok(world.locks.has(path))
    const asked = sweepCalls("pulls.byNumbers")
    assert.equal(asked.length, 1, asked.join("\n"))
    has(asked[0], "first/repo")
    fx.prViews["1"].state = "MERGED"
    has(await judge(), `남김 표시 풂 ${path}: PR #1 머지`)
  })

  test("이미 읽은 PR 은 다시 묻지 않고, 나머지 번호는 한 번에 묻는다", async () => {
    const paths = ["one", "two", "three"].map(spent)
    for (const [i, path] of paths.entries()) {
      fx.prViews[String(20 + i)] = { state: "OPEN" }
      await keep(path, "--until", `PR #${20 + i} 머지`)
      fx.prViews[String(20 + i)] = { state: "MERGED" }
    }
    // 가짜 GitHub 가 브랜치 이름으로 주는 PR 의 번호는 1 이다
    const known = spent("known")
    fx.prViews["1"] = { state: "OPEN" }
    await keep(known, "--until", "PR #1 머지")
    fx.prs.known = ["MERGED", ""]
    rmSync(fx.logFile, { force: true })
    await judge()
    assert.equal(world.locks.size, 0)
    const asked = sweepCalls("pulls.byNumbers")
    assert.equal(asked.length, 1, sweepCalls("pulls.").join("\n"))
    assert.deepEqual(JSON.parse(/\[[\d,]+\]/.exec(asked[0])![0]).sort(), [20, 21, 22])
    assert.equal(sweepCalls("pulls.view").length, 0)
  })
})

describe("오래 남은 남김 표시", () => {
  test("조건 없는 옛 표시는 7일 뒤 한 묶음으로 한 번만 알린다", async () => {
    const [a, b] = [spent("old-a"), spent("old-b")]
    lock(a, "측정 결과가 들어 있다")
    lock(b, "")
    await judge()
    assert.deepEqual(await notices(), [], "7일이 지나지 않았다")
    ageMarks()
    const texts = await notices(Date.now() + GRACE_MS + 1000)
    assert.equal(texts.length, 1)
    for (const part of ["남김 표시 2개", `- ${a}: 측정 결과가 들어 있다`, `- ${b}: (이유 없음)`, "풀리는 조건이 없다", `cleanup keep --release ${a} --repo ${fx.repo}`]) has(texts[0], part)
    await judge()
    assert.deepEqual(await notices(Date.now() + 3 * GRACE_MS), [], "알린 표시는 다시 알리지 않는다")
    assert.match(noticeNext("TEMP-WORKTREE-KEPT 0 x") ?? "", /7일 넘은 남김 표시/)
  })

  test("알린 표시의 명령을 그대로 부르면 이유를 이어 조건을 붙일 수 있다", async () => {
    const path = spent("adopt")
    lock(path, "PR #12 의 측정")
    await judge()
    ageMarks()
    const [text] = await notices()
    has(text, `  조건 붙이기: `)
    has(text, `cleanup keep --release ${path} --repo ${fx.repo} --reason 'PR #12 의 측정' --until <조건>`)
    save()
    const done = await callIn(KEEP, ["--release", path, "--repo", fx.repo, "--reason", "PR #12 의 측정", "--until", "PR #12 머지"])
    assert.equal(done.status, 0, done.stderr)
    fx.prViews["12"] = { state: "MERGED" }
    has(await judge(), `남김 표시 풂 ${path}: PR #12 머지`)
  })

  // utimes 는 밀리초를 반올림할 수 있어 초 단위 시각만 준다
  const lockedSince = (path: string, at: number) => utimesSync(placeFile(path, "locked"), new Date(at), new Date(at))

  test("이 기능 전에 한 표시도 git 이 적은 때부터 7일을 세고, 같은 이유로 다시 표시하면 새로 센다", async () => {
    const path = spent("old")
    lock(path, "a")
    lockedSince(path, Date.now() - MARK_NOTICE_MS - 60_000)
    await judge()
    assert.equal((await notices()).length, 1, "처음 본 차례에 바로 알린다")
    const again = Math.floor(Date.now() / 1000 - 60) * 1000
    lockedSince(path, again)
    await judge()
    assert.deepEqual(saved().marks![path], { lock: "a", since: new Date(again).toISOString(), stuck: "풀리는 조건이 없다" })
  })

  test("보내지 못하면 다음 차례에 다시 알린다", async () => {
    lock(spent("failed"), "a")
    await judge()
    ageMarks()
    await assert.rejects(
      inWorld(() =>
        sendTempNotice(fx.repo, "run_main", Date.now(), () => {
          throw new Error("보내지 못했다")
        }),
      ),
    )
    assert.equal((await notices()).length, 1)
  })
})

describe("조건 없는 표시의 이유에 적힌 PR", () => {
  const DAY_LATER = () => Date.now() + GRACE_MS + 1000
  // 앞에 PR 을 물은 때를 하루 앞으로 당긴다
  function ageAsked(): void {
    inWorld(() => saveEntries(fx.repo, loadOrphans(fx.repo).entries, { mark_prs_at: new Date(Date.now() - GRACE_MS - 1000).toISOString() }))
  }
  const asked = () => sweepCalls("pulls.refsByNumbers").length

  test("모두 머지되거나 닫혔으면 7일을 기다리지 않고 두 명령과 함께 한 번 알리고, 저절로 풀지 않는다", async () => {
    const path = spent("ended")
    lock(path, "#12 와 #13 의 측정을 다시 본다")
    Object.assign(fx.prViews, { "12": { state: "MERGED" }, "13": { state: "CLOSED" } })
    lacks(await judge(), "남김 표시 풂")
    const [text, ...more] = await notices()
    assert.equal(more.length, 0)
    for (const part of [
      "이유에 적힌 PR 이 모두 끝난 남김 표시 1개",
      `- ${path}: #12 와 #13 의 측정을 다시 본다`,
      "이유에 적힌 PR 이 끝났다(PR #12 머지, PR #13 닫힘)",
      `cleanup keep --release ${path} --repo ${fx.repo} --reason '#12 와 #13 의 측정을 다시 본다' --until <조건>`,
      `  풀기: `,
    ])
      has(text, part)
    assert.ok(
      text.split("\n").some((line) => line.endsWith(`cleanup keep --release ${path} --repo ${fx.repo}`)),
      text,
    )
    assert.ok(world.locks.has(path))
    const count = asked()
    ageAsked()
    await judge()
    assert.deepEqual(await notices(DAY_LATER()), [], "다시 알리지 않는다")
    assert.equal(asked(), count, "알린 표시의 PR 은 다시 묻지 않는다")
    assert.ok(world.locks.has(path))
  })

  test("하나라도 열려 있으면 알리지 않고, 하루 뒤 다시 물어 모두 끝났으면 알린다", async () => {
    const path = spent("open")
    lock(path, "#12, #13 을 기다린다")
    fx.prViews["13"] = { state: "MERGED" }
    await judge()
    assert.deepEqual(await notices(), [])
    fx.prViews["12"] = { state: "MERGED" }
    await judge()
    assert.equal(asked(), 1, "하루에 한 번만 묻는다")
    assert.equal(saved().marks![path].ended, undefined)
    ageAsked()
    await judge()
    has((await notices())[0], "PR #12 머지, PR #13 머지")
  })

  test("읽지 못했으면 알리지 않고 하루 뒤 다시 묻는다", async () => {
    const path = spent("unread")
    lock(path, "#77 을 다시 본다")
    await judge()
    await judge()
    assert.equal(asked(), 1)
    assert.equal(saved().marks![path].ended, undefined)
    assert.deepEqual(await notices(), [])
    fx.prViews["77"] = { state: "MERGED" }
    ageAsked()
    await judge()
    has((await notices())[0], "PR #77 머지")
  })

  test("이번 정리가 이미 읽은 PR 은 새로 묻지 않고, 여러 표시의 번호는 한 번에 묻는다", async () => {
    const [known, one, two] = ["known-mark", "one-mark", "two-mark"].map(spent)
    // 가짜 GitHub 가 브랜치 이름으로 주는 PR 의 번호는 1 이다
    spent("read")
    fx.prs.read = ["MERGED", ""]
    lock(known, "#1 뒤에 지운다")
    await judge()
    assert.equal(asked(), 0)
    assert.equal(saved().marks![known].ended, "PR #1 머지")
    Object.assign(fx.prViews, { "21": { state: "MERGED" }, "22": { state: "MERGED" } })
    lock(one, "#21")
    lock(two, "#22")
    await judge()
    assert.equal(asked(), 1)
    has((await notices())[0], "남김 표시 3개")
  })

  test("GH_REPO 가 다른 저장소를 골라도 그 저장소의 같은 번호를 쓰지 않고 origin 의 PR 을 묻는다", async () => {
    const path = spent("other-repo")
    lock(path, "https://github.example/owner/repo/pull/1 뒤에 지운다")
    // 다른 저장소의 #1 은 머지됐고 이번 정리가 이미 읽는다. origin 의 #1 은 열려 있다
    fx.env.GH_REPO = "github.example/other/repo"
    spent("read")
    fx.prs.read = ["MERGED", ""]
    fx.prViews["1"] = { state: "OPEN" }
    await judge()
    const [call, ...more] = sweepCalls("pulls.refsByNumbers")
    assert.equal(more.length, 0)
    has(call, "owner/repo")
    lacks(call, "other/repo")
    assert.equal(saved().marks![path].ended, undefined)
    assert.deepEqual(await notices(), [])
  })

  test("origin 이 ssh 별칭이면 실제 호스트의 저장소에 묻고, origin 을 확인하지 못하면 묻지도 끝난 것으로 적지도 않는다", async () => {
    const path = spent("alias")
    lock(path, "#12 뒤에 지운다")
    fx.prViews["12"] = { state: "MERGED" }
    for (origin of ["", "/srv/git/repo.git"]) {
      await judge()
      assert.equal(asked(), 0, origin)
      assert.equal(saved().marks![path].ended, undefined, origin)
    }
    origin = "git@work-alias:owner/repo.git"
    await judge()
    assert.equal(asked(), 1)
    has(sweepCalls("pulls.refsByNumbers")[0], "github.example")
    assert.equal(saved().marks![path].ended, "PR #12 머지")
  })

  test("7일이 지나 알린 뒤에 PR 이 끝나면 한 번 더 알린다", async () => {
    const path = spent("later")
    lock(path, "#12 를 기다린다")
    await judge()
    ageMarks()
    has((await notices())[0], "7일 넘게 남아 있다")
    fx.prViews["12"] = { state: "MERGED" }
    ageAsked()
    await judge()
    has((await notices(DAY_LATER()))[0], "이유에 적힌 PR 이 모두 끝난 남김 표시 1개")
  })

  test("--forever 로 표시한 것은 이유의 PR 이 끝났거나 7일이 지나도 알리지 않는다", async () => {
    const path = spent("forever")
    save()
    assert.equal((await callIn(KEEP, ["--repo", fx.repo, path, "--reason", "PR #12 부터 날마다 도는 확인 폴더", "--forever"])).status, 0)
    fx.prViews["12"] = { state: "MERGED" }
    lacks(await judge(), "남김 표시 풂")
    ageMarks()
    assert.deepEqual(await notices(), [])
    assert.equal(asked(), 0)
    assert.ok(world.locks.has(path))
  })

  test("미리 보기는 PR 을 묻지도 적지도 않는다", async () => {
    lock(spent("preview"), "#12")
    await runSweep(["--orphans"])
    assert.equal(asked(), 0)
    assert.deepEqual(saved(), { entries: {} })
  })
})

test("짧은 출력은 푼 표시와 풀 표시를 가른다", () => {
  const ctx = { path: null }
  assert.equal(sweepLine("남김 표시 풂 /w/a b: PR #12 머지", ctx), "UNMARKED /w/a b PR #12 머지")
  assert.equal(sweepLine("남김 표시를 풀 것 /w/a: PR #12 머지", ctx), "WOULD-UNMARK /w/a PR #12 머지")
  assert.equal(sweepLine("남김 표시 풀기 실패 /w/a: fatal: x", ctx), "FAILED unmark:/w/a fatal: x")
})
