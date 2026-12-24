// docker 래퍼 본체(docker-wrapper.ts)와 실행기(skills/orch/bin/docker-label)를 본다. 프로세스를 띄우지 않는다.
// docker 실행, docker 조회, Orca 조회, 인덱스 쓰기는 인자로 넣고, 실행기는 import 해 판단 함수만 부른다.
import assert from "node:assert/strict"
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, test } from "node:test"
import { fileURLToPath } from "node:url"
import type { DockerResources } from "../cleanup/docker-index.schema.ts"
import { withRun } from "../proc.ts"
import type { RunResult } from "../proc.ts"
import { allLaunches } from "./launched.ts"
import { added, findOwner, labelArgs, main, parseCommand, rowOfShown } from "./docker-wrapper.ts"
import type { Lookup, Owner, WrapperDeps } from "./docker-wrapper.ts"

const WT = "/repo/worktrees/feat"
const live = (dispatch: string) => ({ dispatchId: dispatch, dispatchStatus: "dispatched", workerState: "working" })
const done = (dispatch: string) => ({ dispatchId: dispatch, dispatchStatus: "completed", workerState: "succeeded" })

function lookup(launches: { dispatch: string; worktree: string }[], rows: Record<string, unknown>[]): Lookup & { asked: string[] } {
  const asked: string[] = []
  return {
    asked,
    mainRepo: () => "/repo",
    launches: () => launches,
    worker: (dispatch) => {
      asked.push(dispatch)
      return rows.find((row) => row.dispatchId === dispatch) ?? null
    },
  }
}

const ok = (stdout = ""): RunResult => ({ code: 0, stdout, stderr: "", timedOut: false })

// 진짜 docker 실행과 조회를 흉내 낸다. exec 가 불리면 state 에 자원이 생긴다
function fakes(
  opts: {
    code?: number
    create?: Partial<DockerResources>
    listFails?: boolean
    cwd?: string
    launches?: { dispatch: string; worktree: string }[]
    rows?: Record<string, unknown>[]
    daemon?: string
    indexedDaemon?: string
  } = {},
) {
  const state: DockerResources = { containers: ["old-c"], images: ["old-i"], volumes: [] }
  const execs: { file: string; args: string[]; env: NodeJS.ProcessEnv }[] = []
  const captures: string[][] = []
  const recorded: { owner: Owner; add: Partial<DockerResources> }[] = []
  const warnings: string[] = []
  const deps: Partial<WrapperDeps> = {
    cwd: opts.cwd ?? `${WT}/sub`,
    env: { PATH: "/bin", ORCH_DISPATCH_ID: "user-value" },
    lookup: lookup(opts.launches ?? [{ dispatch: "d1", worktree: WT }], opts.rows ?? [live("d1")]),
    exec: async (file, args, env) => {
      execs.push({ file, args, env })
      for (const kind of ["containers", "images", "volumes"] as const) state[kind].push(...(opts.create?.[kind] ?? []))
      return opts.code ?? 0
    },
    indexedDaemon: () => opts.indexedDaemon ?? null,
    capture: (_file, args) => {
      if (args.includes("info")) return opts.daemon === "" ? { code: 1, stdout: "", stderr: "Cannot connect", timedOut: false } : ok(`${opts.daemon ?? "daemon-1"}\n`)
      captures.push(args)
      if (opts.listFails) return { code: 1, stdout: "", stderr: "Cannot connect", timedOut: false }
      const kind = args.includes("ps") ? "containers" : args.includes("image") ? "images" : "volumes"
      return ok(state[kind].join("\n"))
    },
    record: ((owner: Owner, add: Partial<DockerResources>) => {
      recorded.push({ owner, add })
      return { ...owner, resources: { containers: [], images: [], volumes: [], ...add } }
    }) as WrapperDeps["record"],
    warn: (line) => warnings.push(line),
  }
  return { deps, execs, captures, recorded, warnings }
}

describe("parseCommand", () => {
  test("REQ1: 라벨 대상 하위 명령과 넣을 위치를 찾는다", () => {
    assert.deepEqual(parseCommand(["run", "-d", "img"]), { kind: "run", globals: 0, at: 1 })
    assert.deepEqual(parseCommand(["create", "img"]), { kind: "create", globals: 0, at: 1 })
    assert.deepEqual(parseCommand(["build", "."]), { kind: "build", globals: 0, at: 1 })
    assert.deepEqual(parseCommand(["buildx", "build", "."]), { kind: "buildx", globals: 0, at: 2 })
    assert.deepEqual(parseCommand(["volume", "create", "v"]), { kind: "volume", globals: 0, at: 2 })
    assert.deepEqual(parseCommand(["compose", "up", "-d"]), { kind: "compose", globals: 0, at: 1 })
  })

  test("REQ1: 아는 전역 옵션은 건너뛰고 그 수를 센다", () => {
    assert.deepEqual(parseCommand(["--context", "colima", "-D", "run", "img"]), { kind: "run", globals: 3, at: 4 })
    assert.deepEqual(parseCommand(["--host=unix:///x.sock", "build", "."]), { kind: "build", globals: 1, at: 2 })
  })

  test("REQ1: 인자 경계를 모르거나 대상이 아닌 하위 명령이면 null 이다", () => {
    for (const argv of [["--weird", "run", "img"], ["ps", "-a"], ["volume", "ls"], ["buildx", "--builder", "b", "build", "."], ["container", "run", "img"], ["--context"], []]) {
      assert.equal(parseCommand(argv), null, argv.join(" "))
    }
  })

  test("run 과 create 만 orch.created 를 함께 붙인다", () => {
    assert.deepEqual(labelArgs("run", "d1"), ["--label", "orch.dispatch=d1", "--label", "orch.created=d1"])
    assert.deepEqual(labelArgs("build", "d1"), ["--label", "orch.dispatch=d1"])
    assert.deepEqual(labelArgs("compose", "d1"), [])
  })
})

describe("findOwner", () => {
  test("REQ1: 워크트리 안이고 살아 있는 dispatch 가 하나면 그 dispatch 다", async () => {
    const got = await findOwner(
      `${WT}/a/b`,
      lookup(
        [
          { dispatch: "d0", worktree: WT },
          { dispatch: "d1", worktree: WT },
        ],
        [done("d0"), live("d1")],
      ),
    )
    assert.deepEqual(got, { dispatch: "d1", repo: "/repo", worktree: WT })
  })

  test("REQ1: 워크트리 밖이면 Orca 를 묻지 않고 null 이다", async () => {
    const l = lookup([{ dispatch: "d1", worktree: WT }], [live("d1")])
    assert.equal(await findOwner("/repo/worktrees/feat-other", l), null)
    assert.deepEqual(l.asked, [])
  })

  test("살아 있는 dispatch 가 없거나 둘이면 null 이다", async () => {
    assert.equal(await findOwner(WT, lookup([{ dispatch: "d1", worktree: WT }], [done("d1")])), null)
    assert.equal(await findOwner(WT, lookup([{ dispatch: "d1", worktree: WT }], [])), null)
    assert.equal(
      await findOwner(
        WT,
        lookup(
          [
            { dispatch: "d1", worktree: WT },
            { dispatch: "d2", worktree: WT },
          ],
          [live("d1"), live("d2")],
        ),
      ),
      null,
    )
  })

  test("REQ1: 후보 하나라도 조회하지 못하거나 응답의 dispatch 가 다르면 남은 하나를 주인으로 보지 않는다", async () => {
    const both = [
      { dispatch: "d1", worktree: WT },
      { dispatch: "d2", worktree: WT },
    ]
    assert.equal(await findOwner(WT, lookup(both, [live("d2")])), null)
    const wrong: Lookup = { mainRepo: () => "/repo", launches: () => both, worker: (dispatch) => (dispatch === "d1" ? live("other") : live(dispatch)) }
    assert.equal(await findOwner(WT, wrong), null)
  })

  test("worker-show 응답을 isLive 가 읽는 행으로 바꾼다", () => {
    const row = rowOfShown({ dispatch: { id: "d1", status: "dispatched" }, worker: { state: "ready" }, terminal: { state: "active" }, terminalResource: { releaseState: "not_requested" } })
    assert.deepEqual(row, { dispatchId: "d1", dispatchStatus: "dispatched", workerState: "ready", terminalState: "active", resource: { releaseState: "not_requested" } })
    assert.equal(rowOfShown({}), null)
  })

  describe("ORCH_DIR", () => {
    let tmp: string
    let saved: string | undefined
    beforeEach(() => {
      tmp = realpathSync(mkdtempSync(join(tmpdir(), "docker-wrapper-")))
      saved = process.env.ORCH_DIR
    })
    afterEach(() => {
      if (saved === undefined) delete process.env.ORCH_DIR
      else process.env.ORCH_DIR = saved
      rmSync(tmp, { recursive: true, force: true })
    })

    test("REQ1: ORCH_DIR 이 있으면 그 루트의 launched-workers 를 본다", async () => {
      const root = join(tmp, "orch-root")
      const worktree = join(tmp, "wt")
      mkdirSync(join(root, "state", "launched-workers"), { recursive: true })
      mkdirSync(join(worktree, "src"), { recursive: true })
      writeFileSync(join(root, "state", "launched-workers", "d7.json"), JSON.stringify({ dispatch: "d7", worktree, terminal: null, run: null }))
      process.env.ORCH_DIR = root
      // 임시 폴더는 git 저장소가 아니다. orch 루트를 찾는 git 호출은 저장소가 아니라는 답을 준다
      const notRepo = (): RunResult => ({ code: 128, stdout: "", stderr: "fatal: not a git repository", timedOut: false })
      const got = await withRun(notRepo, () => findOwner(join(worktree, "src"), { mainRepo: () => tmp, launches: allLaunches, worker: (d) => live(d) }))
      assert.deepEqual(got, { dispatch: "d7", repo: tmp, worktree })
    })
  })
})

describe("main", () => {
  test("REQ1: 워크트리 밖에서는 인자와 환경 변수를 바꾸지 않는다", async () => {
    const f = fakes({ cwd: "/elsewhere" })
    assert.equal(await main(["/usr/bin/docker", "run", "img"], f.deps), 0)
    assert.deepEqual(f.execs[0].args, ["run", "img"])
    assert.equal(f.execs[0].env.ORCH_DISPATCH_ID, "user-value")
    assert.deepEqual(f.recorded, [])
  })

  test("REQ1: 워크트리 안의 run 은 하위 명령 뒤에 라벨을 넣고 새 컨테이너를 인덱스에 적는다", async () => {
    const f = fakes({ create: { containers: ["new-c"] } })
    assert.equal(await main(["/usr/bin/docker", "--context", "c", "run", "-d", "img"], f.deps), 0)
    assert.deepEqual(f.execs[0].args, ["--context", "c", "run", "--label", "orch.dispatch=d1", "--label", "orch.created=d1", "-d", "img"])
    // 목록 조회도 같은 전역 옵션으로 부른다
    assert.deepEqual(f.captures[0], ["--context", "c", "ps", "-aq", "--no-trunc", "--filter", "label=orch.created=d1"])
    assert.deepEqual(f.recorded, [{ owner: { dispatch: "d1", repo: "/repo", worktree: WT, daemon: "daemon-1" }, add: { containers: ["new-c"], images: [], volumes: [] } }])
  })

  test("REQ1: build 와 volume create 는 orch.dispatch 만 넣고 새 이미지와 볼륨을 적는다", async () => {
    const build = fakes({ create: { images: ["new-i"] } })
    await main(["/d", "buildx", "build", "-t", "x", "."], build.deps)
    assert.deepEqual(build.execs[0].args, ["buildx", "build", "--label", "orch.dispatch=d1", "-t", "x", "."])
    assert.deepEqual(build.recorded[0].add, { containers: [], images: ["new-i"], volumes: [] })
    const volume = fakes({ create: { volumes: ["data"] } })
    await main(["/d", "volume", "create", "data"], volume.deps)
    assert.deepEqual(volume.execs[0].args, ["volume", "create", "--label", "orch.dispatch=d1", "data"])
    assert.deepEqual(volume.recorded[0].add.volumes, ["data"])
  })

  test("REQ2: compose 는 인자를 그대로 두고 ORCH_DISPATCH_ID 를 이 dispatch 로 덮는다", async () => {
    const f = fakes({ create: { containers: ["svc"], images: ["built"], volumes: ["pg"] } })
    await main(["/d", "compose", "up", "-d", "--build"], f.deps)
    assert.deepEqual(f.execs[0].args, ["compose", "up", "-d", "--build"])
    assert.equal(f.execs[0].env.ORCH_DISPATCH_ID, "d1")
    assert.deepEqual(f.recorded[0].add, { containers: ["svc"], images: ["built"], volumes: ["pg"] })
  })

  test("데몬 ID 를 읽지 못하거나 인덱스가 다른 데몬의 것이면 라벨 없이 그대로 실행한다", async () => {
    for (const opts of [{ daemon: "" }, { daemon: "daemon-2", indexedDaemon: "daemon-1" }]) {
      const f = fakes(opts)
      await main(["/d", "--context", "remote", "build", "."], f.deps)
      assert.deepEqual(f.execs[0].args, ["--context", "remote", "build", "."])
      assert.deepEqual(f.recorded, [])
    }
  })

  test("docker 가 실패해도 그 사이 생긴 자원을 인덱스에 적고 종료 코드는 그대로 돌려준다", async () => {
    // 빌드는 끝나고 컨테이너를 띄우다 실패했다. 이미지는 인덱스에 있어야 회수된다
    const f = fakes({ code: 1, create: { images: ["built"], volumes: ["pg"] } })
    assert.equal(await main(["/d", "compose", "up", "--build"], f.deps), 1)
    assert.deepEqual(
      f.recorded.map((r) => r.add),
      [{ containers: [], images: ["built"], volumes: ["pg"] }],
    )
    assert.deepEqual(f.warnings, [])
  })

  test("docker 가 실패하고 새로 생긴 자원이 없으면 인덱스에 적지 않는다", async () => {
    const f = fakes({ code: 125 })
    assert.equal(await main(["/d", "run", "img"], f.deps), 125)
    assert.deepEqual(f.recorded, [])
  })

  test("목록을 읽지 못하면 경고 한 줄을 내고 자원 없이 dispatch 만 적으며 종료 코드는 그대로다", async () => {
    const f = fakes({ listFails: true })
    assert.equal(await main(["/d", "run", "img"], f.deps), 0)
    assert.equal(f.warnings.length, 1)
    assert.deepEqual(f.recorded[0].add, {})
  })

  test("인자 경계를 모르면 dispatch 를 찾지 않고 그대로 실행한다", async () => {
    const f = fakes()
    await main(["/d", "--unknown-flag", "run", "img"], f.deps)
    assert.deepEqual(f.execs[0].args, ["--unknown-flag", "run", "img"])
    assert.deepEqual((f.deps.lookup as Lookup & { asked: string[] }).asked, [])
  })

  test("dispatch 조회가 던져도 docker 는 그대로 실행한다", async () => {
    const f = fakes()
    f.deps.lookup = {
      mainRepo: () => "/repo",
      launches: () => [{ dispatch: "d1", worktree: WT }],
      worker: () => {
        throw new Error("orca 없음")
      },
    }
    assert.equal(await main(["/d", "run", "img"], f.deps), 0)
    assert.deepEqual(f.execs[0].args, ["run", "img"])
  })

  test("added 는 실행 뒤에 새로 생긴 것만 낸다", () => {
    assert.deepEqual(added({ containers: ["a"], images: [], volumes: ["v"] }, { containers: ["a", "b"], images: ["i"], volumes: ["v"] }), { containers: ["b"], images: ["i"], volumes: [] })
  })
})

describe("실행기 skills/orch/bin/docker-label", () => {
  const LAUNCHER = fileURLToPath(new URL("../../../bin/docker-label", import.meta.url))
  type Launcher = {
    realDocker: (self: string, pathValue: string) => string | null
    entryOf: (self: string) => string | null
    commandFor: (self: string, argv: string[], pathValue: string) => string[] | null
  }
  let tmp: string
  let launcher: Launcher
  beforeEach(async () => {
    tmp = realpathSync(mkdtempSync(join(tmpdir(), "docker-launcher-")))
    launcher = (await import(LAUNCHER)) as Launcher
  })
  afterEach(() => rmSync(tmp, { recursive: true, force: true }))

  function exe(dir: string, text: string): string {
    mkdirSync(dir, { recursive: true })
    const file = join(dir, "docker")
    writeFileSync(file, text)
    chmodSync(file, 0o755)
    return file
  }

  test("PATH 에서 자기 자신과 표지가 있는 사본을 건너뛰고 다음 docker 를 고른다", () => {
    const self = exe(join(tmp, "local"), "#!/usr/bin/env node\n// fos-skills docker wrapper\n")
    exe(join(tmp, "plugin"), "#!/usr/bin/env node\n// fos-skills docker wrapper\n")
    const real = exe(join(tmp, "brew"), "#!/bin/sh\n")
    const pathValue = [join(tmp, "local"), join(tmp, "missing"), join(tmp, "plugin"), join(tmp, "brew")].join(":")
    assert.equal(launcher.realDocker(self, pathValue), real)
    assert.equal(launcher.realDocker(self, join(tmp, "local")), null)
  })

  test("대상 낱말이 없으면 진짜 docker 를 바로 부르고, 있으면 번들 진입점을 거친다", () => {
    const real = exe(join(tmp, "brew"), "#!/bin/sh\n")
    const self = realpathSync(LAUNCHER)
    assert.deepEqual(launcher.commandFor(self, ["ps", "-a"], join(tmp, "brew")), [real, "ps", "-a"])
    const through = launcher.commandFor(self, ["run", "img"], join(tmp, "brew"))
    assert.deepEqual(through?.slice(-4), [fileURLToPath(new URL("../../../bin/docker.ts", import.meta.url)), real, "run", "img"])
  })

  test("사본 옆에 진입점도 orch 실행기도 없으면 진입점이 없어 그대로 실행한다", () => {
    const self = exe(join(tmp, "local"), "// fos-skills docker wrapper\n")
    assert.equal(launcher.entryOf(self), null)
  })
})
