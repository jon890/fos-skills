// 빌드 캐시 줄이기 작업을 main 으로 부른다. docker, colima, du, ps 는 상태를 가진 가짜(Machine)가 답하고 프로세스는 띄우지 않는다.
// machine-cleanup 의 함수가 띄우는 명령은 setHost 로, orch 의 명령은 run 가짜로 같은 상태에 닿는다. 받은 명령은 모두 calls 에 남는다.
import "../../tests/helpers/session-env.ts"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import type { SpawnSyncReturns } from "node:child_process"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, describe, test } from "node:test"
import { restoreHost, setHost } from "../../../machine-cleanup/scripts/io.ts"
import { inProcess } from "../../tests/helpers/in-process.ts"
import { repoGit } from "../../tests/helpers/repo-git.ts"
import { queuedNotices } from "../../tests/fixtures/queued-notices.ts"
import { withLocker } from "../lib/flock.ts"
import { withRun, type RunOptions, type RunResult } from "../lib/proc.ts"
import { withPidTable } from "../lib/process.ts"
import { Queue } from "../slot/heavy-slot.ts"
import { engineEnv, groupWait, LIMIT_OPTIONS, main, nextRun, pruneArgs, pruneOptions, reclaimableBytes, WAITER } from "./docker-cache-job.ts"

const GB = 1e9
const GIB = 1024 ** 3
// lib/proc.ts 의 run 이 시간 제한을 받지 않았을 때 쓰는 값
const RUN_DEFAULT_MS = 60_000
const DAY = 24 * 60 * 60 * 1000
const NOW = 1_800_000_000_000
const NEW_HELP =
  "Usage:  docker buildx prune\n\nOptions:\n  -a, --all                    Include internal/frontend images\n      --builder string         Override the configured builder instance\n  -f, --force                  Do not prompt\n      --max-used-space bytes   Maximum amount\n      --reserved-space bytes   Amount of disk space\n"
const MIDDLE_HELP = NEW_HELP.replace(/ +--max-used-space.*\n/, "")
const OLD_HELP =
  "Usage:  docker builder prune\n\nOptions:\n  -a, --all                  Remove all unused build cache\n  -f, --force                Do not prompt\n      --keep-storage bytes   Amount of disk space to keep for cache\n"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

// 세워 둔 지우는 명령의 pid. 이 테스트에서는 없는 프로세스다
const COMMAND_PID = 99999998
const DEAD_PID = 99999997
// info 는 켜졌는지 물었을 때의 실패, items 는 캐시 항목의 크기(오래 쓰지 않은 것부터)다. items 가 없으면 cache 를 1GB 항목으로 나눈다
type Engine = {
  endpoint: string
  up?: boolean
  info?: () => Partial<RunResult>
  items?: number[]
  cache?: number | "broken"
  help?: string
  prune?: (args: string[]) => Partial<RunResult> | null
  floor?: number
}
type Setup = {
  limit?: unknown
  engines?: Record<string, Engine>
  colima?: { disk: number; used: number; trim?: "fail" | "stuck" }
  ps?: (argv: string[]) => string
  docker?: Partial<RunResult>
  run?: string | null
  // 사용자의 환경 변수
  env?: Record<string, string>
  // 지우는 명령이 끝나기 전에 부른다
  running?: () => Promise<void>
}

const sock = (home: string) => `unix://${home}/.colima/default/docker.sock`

// 컴퓨터 하나. 켜진 Colima 하나가 기본이고 캐시는 30GB, VM 은 디스크 파일 40GiB 에 사용량 39GiB 다
function machine(given: Setup | ((home: string) => Setup) = {}) {
  const root = mkdtempSync(join(tmpdir(), "docker-cache-"))
  roots.push(root)
  const home = join(root, "home")
  const orch = join(root, "orch")
  const machineDir = join(root, "machine")
  const config = join(root, "machine.json")
  for (const dir of [home, orch, join(root, ".git"), join(root, "other", ".git")]) mkdirSync(dir, { recursive: true })
  const setup = typeof given === "function" ? given(home) : given
  const limit = (value: unknown) => writeFileSync(config, JSON.stringify(value === undefined ? {} : { machine: { docker_cache_gb: value } }))
  limit("limit" in setup ? setup.limit : 20)
  const engines: Record<string, Engine> = setup.engines ?? { colima: { endpoint: sock(home), cache: 30 * GB } }
  const vm = { disk: 40 * GIB, used: 39 * GIB, ...setup.colima }
  const disk = join(home, ".colima/_lima/_disks/colima/datadisk")
  mkdirSync(dirname(disk), { recursive: true })
  writeFileSync(disk, "")
  // Docker Desktop 과 OrbStack 은 앱이 있어야 설치된 것이다
  const apps = join(root, "apps")
  for (const [name, app] of [
    ["desktop-linux", "Docker.app"],
    ["orbstack", "OrbStack.app"],
  ])
    if (engines[name]) mkdirSync(join(apps, app), { recursive: true })
  const calls: string[][] = []
  // 사용자의 buildx 저장소나 BUILDX_BUILDER 가 고른 원격 빌더로 간 명령
  const remoteBuilder: string[][] = []
  const ok = (stdout = ""): Partial<RunResult> => ({ stdout })
  const fail = (stderr: string): Partial<RunResult> => ({ code: 1, stderr })

  // 엔진처럼 항목을 하나씩 통째로 지우고, 지우기 전에 남은 크기를 상한과 비교한다(BuildKit cache/manager.go). floor 는 쓰는 중이라 지우지 못하는 양이다
  function shrink(engine: Engine, limitBytes: number): void {
    const items = engine.items ?? Array.from({ length: Number(engine.cache) / GB }, () => GB)
    const total = () => items.reduce((sum, size) => sum + size, 0)
    while (items.length > 0 && total() >= limitBytes && total() - items[0] >= (engine.floor ?? 0)) items.shift()
    if (engine.items) engine.items = items
    engine.cache = total()
  }

  // 진짜 docker 처럼 환경 변수로 대상을 고른다. DOCKER_HOST 가 DOCKER_CONTEXT 보다 앞서고, builder 명령은 BUILDX_BUILDER 나 buildx 저장소에 등록된 빌더가 둘보다 앞선다
  function docker(args: string[], env: Record<string, string | undefined>): Partial<RunResult> {
    if (setup.docker) return setup.docker
    if (args[0] === "context") {
      assert.equal(args[1], "ls", `context 는 목록만 읽는다: ${args.join(" ")}`)
      return ok(
        Object.entries(engines)
          .map(([Name, { endpoint }]) => JSON.stringify({ Name, DockerEndpoint: endpoint }))
          .join("\n"),
      )
    }
    const named = args[0] === "--context" ? args[1] : env.DOCKER_HOST ? undefined : env.DOCKER_CONTEXT
    const rest = args[0] === "--context" ? args.slice(2) : args
    if (named === undefined) assert.ok(env.DOCKER_HOST, `대상을 지정하지 않은 명령: ${args.join(" ")}`)
    const engine = named === undefined ? Object.values(engines).find(({ endpoint }) => endpoint === env.DOCKER_HOST) : (engines[named] as Engine | undefined)
    if (rest[0] === "builder") {
      const store = join(env.BUILDX_CONFIG ?? join(home, ".docker/buildx"), "instances")
      if (env.BUILDX_BUILDER || (existsSync(store) && readdirSync(store).length > 0)) {
        remoteBuilder.push(rest)
        return ok("Total:\t90GB\n")
      }
    }
    if (!engine && named !== undefined) return fail(`Failed to initialize: unable to resolve docker endpoint: context "${named}": context not found: open /x/meta.json: no such file or directory`)
    if (!engine) return fail(`failed to connect to the docker API at ${env.DOCKER_HOST}: connect: no such file or directory`)
    if (engine.up === false) return fail(`Cannot connect to the Docker daemon at ${engine.endpoint}. Is the docker daemon running?`)
    if (rest[0] === "info") return engine.info?.() ?? ok()
    if (rest[0] === "system") {
      if (engine.cache === "broken") return ok("not json\n")
      const size = `${((engine.cache ?? 0) / GB).toFixed(2)}GB`
      return ok(`{"Type":"Images","Reclaimable":"90GB (99%)","Size":"90GB"}\n{"Type":"Build Cache","Reclaimable":"${size}","Size":"99GB"}\n`)
    }
    if (rest.join(" ") === "builder prune --help") return ok(engine.help ?? NEW_HELP)
    if (rest[0] === "builder" && rest[1] === "prune") {
      const answer = engine.prune?.(rest)
      if (answer) return answer
      shrink(engine, Number(rest.at(-1)))
      return ok("Total:\t10GB\n")
    }
    throw new Error(`모르는 docker 명령: ${args.join(" ")}`)
  }

  // 받은 명령을 남기고 답한다. DOCKER_HOST 로 대상을 준 docker 명령은 `@<주소>` 를 함께 남긴다. timeoutMs 는 그 명령에 준 시간 제한이다
  function answer(argv: string[], timeoutMs: number | undefined, given: Record<string, string | undefined> = {}): RunResult {
    const [bin, ...args] = argv
    calls.push(bin === "docker" && given.DOCKER_HOST ? [bin, `@${given.DOCKER_HOST}`, ...args] : argv)
    assert.ok(timeoutMs && timeoutMs <= 30 * 60_000, `시간 제한이 없는 명령: ${argv.join(" ")}`)
    let done: Partial<RunResult>
    if (bin === "docker") done = docker(args, { ...process.env, ...given })
    else if (bin === "ps") done = ok(setup.ps?.(argv) ?? "")
    else if (bin === "du") done = ok(`${vm.disk / 1024}\t${disk}\n`)
    else if (bin === "colima" && args.includes("df")) done = ok(`Used\n${vm.used}\n`)
    else if (bin === "colima" && args.includes("sh")) {
      if (vm.trim === "fail") done = fail("sudo: a password is required")
      else {
        // 줄인 캐시만큼 사용량도 줄어 있다고 본다
        if (vm.trim !== "stuck") vm.disk = Math.min(vm.disk, vm.used + GIB)
        done = ok("/mnt/lima-colima: 9 GiB (9663676416 bytes) trimmed\n")
      }
    } else throw new Error(`모르는 명령: ${argv.join(" ")}`)
    return { code: 0, stdout: "", stderr: "", timedOut: false, ...done }
  }

  // 지우는 명령. 세워 둔 채 onStart 를 기다리고, 그 일이 끝나야 docker 를 시작한다
  async function waiter(argv: string[], opts: RunOptions): Promise<RunResult> {
    assert.deepEqual(argv.slice(0, 3), ["perl", "-e", WAITER])
    assert.ok(Number(argv[3]) * 1000 > (opts.timeoutMs ?? 0), "작업이 살아 있는 동안에는 작업의 시간 제한이 먼저다")
    assert.deepEqual([opts.group, opts.input], [true, "go\n"])
    try {
      await opts.onStart?.(COMMAND_PID)
    } catch {
      return { code: 125, stdout: "", stderr: "", timedOut: false }
    }
    const done = answer(argv.slice(4), opts.timeoutMs, opts.env)
    await setup.running?.()
    return done
  }

  const run = setup.run === undefined ? "run-1" : setup.run
  // times 만큼 함께 부른다
  async function go({ now = NOW, times = 1, repos = [root] }: { now?: number; times?: number; repos?: string[] } = {}) {
    const from = calls.length
    const before = setHost({
      spawn: (command, args, opts) => {
        const done = answer([command, ...args], opts?.timeout)
        return { status: done.code, signal: null, stdout: Buffer.from(done.stdout), stderr: Buffer.from(done.stderr), pid: 1, output: [] } as SpawnSyncReturns<Buffer>
      },
      sleep: () => {},
    })
    try {
      const done = await inProcess(
        () =>
          withLocker(
            async (_file, fn) => fn(),
            async () => {
              const jobs = Array.from({ length: times }, (_, i) => main(["--repo", repos[i % repos.length], ...(run ? ["--run", run] : [])]))
              return Math.max(...(await Promise.all(jobs)))
            },
          ),
        {
          env: { HOME: home, ORCH_DIR: orch, ORCH_MACHINE_DIR: machineDir, ORCH_MACHINE_CONFIG: config, MAC_CLEANUP_APP_DIRS: apps, ...setup.env },
          now,
          runner: repoGit((argv, opts) => answer(argv, opts?.timeoutMs ?? RUN_DEFAULT_MS, opts?.env)),
          asyncRunner: waiter,
        },
      )
      assert.equal(done.code, 0, done.stderr)
      const made = calls.slice(from)
      return { ...done, lines: done.stdout.split("\n").filter(Boolean), calls: made, prunes: made.filter((argv) => argv.includes("prune") && !argv.includes("--help")) }
    } finally {
      restoreHost(before)
    }
  }
  const state = () => {
    const file = join(machineDir, "docker-cache.json")
    return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null
  }
  const notices = () => queuedNotices(orch).map((row) => `${row.kind} ${row.text}`)
  // 그 런타임의 소켓으로 간 지우는 명령
  const prune = (name: string, option = "--max-used-space", bytes = 20 * GB) => ["docker", `@${engines[name].endpoint}`, "builder", "prune", "-f", option, String(bytes)]
  return { root, home, apps, machineDir, prune, remoteBuilder, engines, vm, calls, go, state, notices, limit, setup }
}

const cutText = (cut: string, left: string) => `빌드 캐시 ${cut} 를 지워 ${left} 가 남았다(상한 20.0GB. 항목을 통째로 지워 상한보다 더 줄 수 있다)`
const isTrim = (argv: string[]) => argv[0] === "colima" && argv.includes("sh")

describe("줄이기", () => {
  test("상한을 넘으면 그 런타임의 캐시를 상한을 밑돌 때까지만 줄이고 회수한 뒤 양을 한 줄로 알린다", async () => {
    const m = machine({ colima: { disk: 60 * GIB, used: 29 * GIB } })
    const r = await m.go()
    assert.deepEqual(r.prunes, [m.prune("colima")])
    assert.equal(m.engines.colima.cache, 19 * GB)
    const text = `DOCKER-CACHE Colima 프로필 default: ${cutText("11.0GB", "19.0GB")}. VM 디스크 파일을 32.2GB 줄여 맥으로 돌려줬다`
    assert.deepEqual(r.lines, [text])
    assert.deepEqual(m.notices(), [text])
    assert.deepEqual(m.state(), { finished_at: NOW, limit_gb: 20, failed_days: 0, failure_told: false })
  })

  test("상한 이하이고 VM 의 빈 공간도 기준 이하면 지우지도 알리지도 않고 끝낸 시각만 적는다", async () => {
    const m = machine((home) => ({ engines: { colima: { endpoint: sock(home), cache: 20 * GB } } }))
    const r = await m.go()
    assert.deepEqual(r.prunes, [])
    assert.equal(r.calls.some(isTrim), false)
    assert.deepEqual(r.lines, [])
    assert.deepEqual(m.notices(), [])
    assert.equal(m.state().finished_at, NOW)
  })

  test("이미지와 나눠 쓰는 캐시가 든 SIZE 가 아니라 RECLAIMABLE 로 판단한다", async () => {
    const m = machine((home) => ({ engines: { colima: { endpoint: sock(home), cache: 5 * GB } } }))
    assert.deepEqual((await m.go()).prunes, [])
  })

  test("크기를 읽지 못하면 지우지 않고 실패로 남긴다", async () => {
    const m = machine((home) => ({ engines: { colima: { endpoint: sock(home), cache: "broken" } } }))
    const r = await m.go()
    assert.deepEqual(r.prunes, [])
    assert.match(r.lines.join("\n"), /^DOCKER-CACHE-FAIL Colima 프로필 default: 빌드 캐시의 크기를 읽지 못해 지우지 않는다$/)
    assert.equal(m.state().failed_days, 1)
  })

  test("이미지, 컨테이너, 볼륨을 지우거나 context 를 바꾸거나 런타임을 켜는 명령을 보내지 않는다", async () => {
    const m = machine({ colima: { disk: 60 * GIB, used: 29 * GIB } })
    const r = await m.go()
    const allowed = /^(?:docker (?:context ls|--context \S+ info$|@unix:\S+ (?:info$|system df|builder prune))|colima ssh |du |ps )/
    assert.deepEqual(
      r.calls.map((argv) => argv.join(" ")).filter((line) => !allowed.test(line)),
      [],
    )
  })

  test("줄인 뒤에도 상한을 넘게 남으면 지운 것이 없어도 실패로 세지 않고 로그에 남긴다", async () => {
    const m = machine((home) => ({ engines: { colima: { endpoint: sock(home), cache: 30 * GB, floor: 30 * GB } } }))
    const r = await m.go()
    assert.match(r.lines.join("\n"), /DOCKER-CACHE-LEFT .*30\.0GB 가 남았다\(상한 20\.0GB\)/)
    assert.deepEqual(m.notices(), [])
    assert.equal(m.state().failed_days, 0)
  })

  test("상한은 넘지 않게 하는 크기다. 큰 항목 하나뿐이면 통째로 지워지고, 알림이 남은 양과 까닭을 말한다", async () => {
    const one = machine((home) => ({ engines: { colima: { endpoint: sock(home), items: [21 * GB], cache: 21 * GB } } }))
    await one.go()
    assert.equal(one.engines.colima.cache, 0)
    assert.deepEqual(one.notices(), [`DOCKER-CACHE Colima 프로필 default: ${cutText("21.0GB", "0B")}`])
    assert.equal(one.state().failed_days, 0)
    // 마지막에 지운 항목만큼만 더 줄고, 그보다 최근의 항목은 남는다
    const several = machine((home) => ({ engines: { colima: { endpoint: sock(home), items: [5 * GB, 9 * GB, 8 * GB, 6 * GB], cache: 28 * GB } } }))
    await several.go()
    assert.deepEqual(several.engines.colima.items, [8 * GB, 6 * GB])
  })

  test("시간을 넘겨 끊겨도 그때까지 줄인 양을 알리고 실패로 센다", async () => {
    const m = machine((home) => {
      const engine: Engine = {
        endpoint: sock(home),
        cache: 30 * GB,
        prune: () => {
          engine.cache = 26 * GB
          return { code: 124, timedOut: true }
        },
      }
      return { engines: { colima: engine } }
    })
    const r = await m.go()
    assert.equal(r.prunes.length, 1)
    assert.match(r.lines.join("\n"), /DOCKER-CACHE-FAIL .*시간 안에 끝나지 않았다/)
    assert.deepEqual(m.notices(), [`DOCKER-CACHE Colima 프로필 default: ${cutText("4.0GB", "26.0GB")}`])
    assert.equal(m.state().failed_days, 1)
  })
})

describe("상한 옵션", () => {
  const cases: [string, string, string][] = [
    ["새 buildx", NEW_HELP, "--max-used-space"],
    ["--max-used-space 가 없는 buildx", MIDDLE_HELP, "--reserved-space"],
    ["buildx 없이 도는 docker", OLD_HELP, "--keep-storage"],
  ]
  for (const [name, help, option] of cases) {
    test(`${name} 의 도움말에 있는 상한 옵션을 쓴다`, async () => {
      const m = machine((home) => ({ engines: { colima: { endpoint: sock(home), cache: 30 * GB, help } } }))
      assert.deepEqual((await m.go()).prunes, [m.prune("colima", option)])
    })
  }

  test("상한 옵션을 찾지 못하면 지우지 않고 이유를 남긴다", async () => {
    for (const help of ["Usage: docker builder prune\n\nOptions:\n  -f, --force   Do not prompt\n", ""]) {
      const m = machine((home) => ({ engines: { colima: { endpoint: sock(home), cache: 30 * GB, help } } }))
      const r = await m.go()
      assert.deepEqual(r.prunes, [])
      assert.match(r.lines.join("\n"), /상한 옵션을 찾지 못해 지우지 않는다/)
    }
  })

  test("엔진이 낮아 buildx 가 --max-used-space 를 거절하면 --reserved-space 로 다시 보낸다. 다른 실패는 다시 보내지 않는다", async () => {
    const refuse = (stderr: string) => (args: string[]) => (args.includes("--max-used-space") ? { code: 1, stderr } : null)
    const old = machine((home) => ({
      engines: { colima: { endpoint: sock(home), cache: 30 * GB, prune: refuse("ERROR: buildkit v0.17.0+ is required for max-used-space and min-free-space filters\n") } },
    }))
    assert.deepEqual((await old.go()).prunes, [old.prune("colima"), old.prune("colima", "--reserved-space")])
    assert.equal(old.state().failed_days, 0)
    const broken = machine((home) => ({ engines: { colima: { endpoint: sock(home), cache: 30 * GB, prune: refuse("ERROR: connection reset\n") } } }))
    const r = await broken.go()
    assert.deepEqual(r.prunes, [broken.prune("colima")])
    assert.match(r.lines.join("\n"), /DOCKER-CACHE-FAIL .*ERROR: connection reset/)
  })

  test("지우는 명령에는 늘 1GB 이상의 십진 바이트 상한이 있고 -a 가 없다. 그렇지 않은 값이면 만들지 않는다", () => {
    for (const option of LIMIT_OPTIONS) {
      const args = pruneArgs(option, 1.5 * GB)
      assert.deepEqual(args.slice(-2), [option, "1500000000"])
      assert.equal(args.includes("-a") || args.includes("--all"), false)
    }
    for (const bytes of [0, -1, 1, GB - 1, Number.NaN, Number.POSITIVE_INFINITY, 1e21, 2 ** 53, GB + 0.5])
      assert.throws(() => pruneArgs("--keep-storage", bytes), /상한이 틀려 지우지 않는다/, String(bytes))
  })

  test("prune 명령은 pruneArgs 한 곳에서만 만든다", () => {
    for (const file of ["docker-cache-job.ts", "steps/docker-cache.ts"]) {
      const code = readFileSync(join(import.meta.dirname, file), "utf8").replace(/^\s*\/\/.*$/gm, "")
      // 도움말을 읽는 줄은 지우지 않는다
      const made = code.split("\n").filter((line) => line.includes('"prune"') && !line.includes('"--help"'))
      assert.equal(made.length, file === "docker-cache-job.ts" ? 1 : 0, made.join("\n"))
      assert.equal(/["'`]-?-?[af]*a[af]*["'`]|--all/.test(code.replace(/open\w+\(.*\)/g, "")), false)
    }
  })

  test("도움말과 크기 줄을 읽는다", () => {
    assert.deepEqual(pruneOptions(NEW_HELP), ["--max-used-space", "--reserved-space"])
    // 설명 글에 나온 이름은 옵션이 아니다
    assert.deepEqual(pruneOptions("Flag --keep-storage is gone, use --max-used-space\n"), [])
    assert.equal(reclaimableBytes('{"Type":"Build Cache","Reclaimable":"29.03GB"}'), 29.03 * GB)
    assert.equal(reclaimableBytes('{"Type":"Build Cache","Reclaimable":"1.5GB (50%)"}'), 1.5 * GB)
    assert.equal(reclaimableBytes('{"Type":"Images","Reclaimable":"29GB"}'), null)
    assert.equal(reclaimableBytes('{"Type":"Build Cache"}'), null)
    assert.equal(reclaimableBytes(""), null)
  })
})

describe("대상", () => {
  test("꺼진 런타임과 이 맥 밖의 엔진은 크기도 보지 않고, 켜진 런타임은 저마다의 소켓으로 줄인다", async () => {
    const m = machine((home) => ({
      engines: {
        colima: { endpoint: sock(home), up: false, cache: 90 * GB },
        "desktop-linux": { endpoint: `unix://${home}/.docker/run/docker.sock`, cache: 50 * GB },
        prod: { endpoint: "ssh://deploy@prod.example.com", cache: 90 * GB },
        lab: { endpoint: "tcp://10.0.0.5:2376", cache: 90 * GB },
        orbstack: { endpoint: `unix://${home}/.orbstack/run/docker.sock`, cache: 40 * GB },
      },
    }))
    const r = await m.go()
    assert.deepEqual(r.prunes, [m.prune("desktop-linux"), m.prune("orbstack")])
    assert.equal(
      r.calls.some((argv) => argv.some((arg) => /prod|lab|10\.0\.0\.5/.test(arg))),
      false,
      "이 맥 밖의 엔진에 명령을 보냈다",
    )
    assert.deepEqual(
      r.calls.filter((argv) => argv[0] === "docker" && argv.some((arg) => arg === "colima" || arg.includes(".colima/"))).map((argv) => argv.join(" ")),
      ["docker --context colima info", `docker @${sock(m.home)} info`],
    )
    assert.equal(r.calls.some(isTrim), false, "회수 명령이 없는 런타임은 넘어간다")
    assert.deepEqual(m.notices(), [`DOCKER-CACHE Docker Desktop: ${cutText("31.0GB", "19.0GB")}, OrbStack: ${cutText("21.0GB", "19.0GB")}`])
  })

  test("context 와 이름이 같은 원격 빌더가 등록돼 있고 환경 변수가 다른 대상을 골라도, 모든 명령이 확인한 소켓으로만 간다", async () => {
    const m = machine()
    m.setup.env = { BUILDX_BUILDER: "colima", BUILDX_CONFIG: join(m.home, ".docker/buildx"), DOCKER_CONTEXT: "prod", DOCKER_HOST: "tcp://10.0.0.5:2376", DOCKER_TLS_VERIFY: "1" }
    m.engines.prod = { endpoint: "ssh://deploy@prod.example.com", cache: 90 * GB }
    mkdirSync(join(m.home, ".docker/buildx/instances"), { recursive: true })
    writeFileSync(join(m.home, ".docker/buildx/instances/colima"), '{"Driver":"remote","Nodes":[{"Endpoint":"tcp://10.0.0.5:1234"}]}')
    const r = await m.go()
    assert.deepEqual(r.prunes, [m.prune("colima")])
    assert.deepEqual(m.remoteBuilder, [])
    assert.equal(m.engines.prod.cache, 90 * GB)
    assert.deepEqual(
      r.calls.filter((argv) => argv[0] === "docker" && argv[1] !== "context").map((argv) => argv.slice(1, 3).join(" ")),
      ["--context colima", ...["system", "builder", "builder", "system"].map((name) => `@${sock(m.home)} ${name}`)],
      "크기, 도움말, 줄이기, 다시 재기가 같은 소켓으로 간다",
    )
  })

  test("확인한 뒤 context 가 원격으로 바뀌어도 확인한 소켓으로만 간다", async () => {
    const m = machine()
    const first = m.engines.colima
    let looked = 0
    m.setup.ps = (argv) => {
      if (!argv.includes("pid=,command=")) return ""
      looked += 1
      // 마지막으로 빌드를 보는 때다. 이 뒤로 colima 라는 이름은 원격 엔진을 가리킨다
      if (looked === 2) Object.assign(m.engines, { colima: { endpoint: "ssh://deploy@prod.example.com", cache: 90 * GB }, moved: first })
      return ""
    }
    const r = await m.go()
    assert.equal(looked, 2)
    assert.deepEqual(r.prunes, [m.prune("moved")])
    assert.equal(m.engines.colima.cache, 90 * GB)
  })

  // ssh 전달이나 프록시가 만든 unix 소켓 뒤에는 원격 엔진이 있을 수 있다. 주소만으로는 이 컴퓨터의 엔진인지 모른다
  const forwards: [string, (m: ReturnType<typeof machine>) => string, string][] = [
    ["모르는 자리의 소켓", (m) => join(m.root, "tunnel/docker.sock"), "tunnel"],
    ["설치되지 않은 런타임의 소켓 경로", (m) => join(m.home, ".orbstack/run/docker.sock"), "orbstack"],
    [
      "Colima 의 소켓 경로에서 다른 소켓을 가리키는 링크",
      (m) => {
        mkdirSync(join(m.home, ".colima/default"), { recursive: true })
        symlinkSync(join(m.root, "tunnel/docker.sock"), join(m.home, ".colima/default/docker.sock"))
        return join(m.home, ".colima/default/docker.sock")
      },
      "colima",
    ],
  ]
  for (const [name, at, context] of forwards) {
    test(`전달용 소켓(${name})에는 아무 명령도 보내지 않고, 하루 한 번 로그에 남긴다`, async () => {
      const m = machine({ engines: {} })
      const socket = at(m)
      for (const file of [join(m.root, "tunnel/docker.sock"), socket]) {
        mkdirSync(dirname(file), { recursive: true })
        if (!existsSync(file)) writeFileSync(file, "")
      }
      m.engines[context] = { endpoint: `unix://${socket}`, cache: 90 * GB }
      const r = await m.go()
      assert.equal(m.engines[context].cache, 90 * GB)
      const sent = r.calls.filter((argv) => argv[0] === "docker" && argv.some((arg) => arg === context || arg.includes(socket) || arg.includes("tunnel")))
      assert.deepEqual(sent, [], "전달용 소켓으로 명령이 갔다")
      assert.equal(r.lines.length, 1)
      assert.match(r.lines[0], /^DOCKER-CACHE-SKIP .*확인하지 못한 소켓이라 줄이지 않는다$/)
      assert.deepEqual(m.notices(), [])
      assert.equal(m.state().failed_days, 0)
      assert.deepEqual((await m.go({ now: NOW + 60_000 })).lines, [])
    })
  }

  test("빌드 때문에 미룬 틱에는 전달용 소켓의 로그를 남기지 않고, 그날을 끝낼 때 한 번 남긴다", async () => {
    const m = machine()
    const tunnel = join(m.root, "tunnel.sock")
    writeFileSync(tunnel, "")
    m.engines.tunnel = { endpoint: `unix://${tunnel}`, cache: 90 * GB }
    const skips = (lines: string[]) => lines.filter((line) => line.includes("확인하지 못한 소켓")).length
    let looked = 0
    m.setup.ps = (argv) => (argv.includes("pid=,command=") && ++looked % 2 === 0 ? "  900 docker build .\n" : "")
    for (const minute of [0, 1]) assert.equal(skips((await m.go({ now: NOW + minute * 60_000 })).lines), 0)
    m.setup.ps = () => ""
    assert.equal(skips((await m.go({ now: NOW + 120_000 })).lines), 1)
  })

  test("전달용 소켓이 있어도 확인한 런타임은 줄인다. /var/run 처럼 그 소켓을 가리키는 링크로 와도 같다", async () => {
    const m = machine((home) => ({ engines: { "desktop-linux": { endpoint: `unix://${home}/.docker/run/docker.sock`, cache: 30 * GB } } }))
    const real = join(m.home, ".docker/run/docker.sock")
    const [link, tunnel] = [join(m.root, "docker.sock"), join(m.root, "tunnel.sock")]
    mkdirSync(dirname(real), { recursive: true })
    for (const file of [real, tunnel]) writeFileSync(file, "")
    symlinkSync(real, link)
    m.engines["desktop-linux"].endpoint = `unix://${link}`
    m.engines.tunnel = { endpoint: `unix://${tunnel}`, cache: 90 * GB }
    m.setup.ps = () => {
      // 링크가 그 뒤 다른 곳을 가리켜도 실제 주소로 간다
      m.engines["desktop-linux"].endpoint = `unix://${real}`
      return ""
    }
    m.engines["desktop-linux"].endpoint = `unix://${link}`
    const r = await m.go()
    assert.deepEqual(r.prunes, [["docker", `@unix://${real}`, ...m.prune("desktop-linux").slice(2)]])
    assert.equal(m.engines.tunnel.cache, 90 * GB)
  })

  test("이 컴퓨터의 소켓이 아니면 명령의 환경을 만들지 않고, 빈 buildx 저장소는 끝나면 지운다", async () => {
    for (const socket of ["ssh://a@b", "tcp://127.0.0.1:2375", "npipe:////./pipe/docker_engine", ""]) assert.throws(() => engineEnv(socket, "/x"), /이 컴퓨터의 소켓이 아니어서/, socket)
    const env = engineEnv("unix:///a.sock", "/x")
    for (const name of ["BUILDX_BUILDER", "DOCKER_CONTEXT"]) assert.ok(name in env && env[name] === undefined, name)
    const m = machine()
    const temp = join(m.root, "tmp")
    mkdirSync(temp)
    m.setup.env = { TMPDIR: temp }
    m.engines.colima.prune = () => {
      assert.equal(readdirSync(temp).length, 1)
      return null
    }
    assert.equal((await m.go()).prunes.length, 1)
    assert.deepEqual(readdirSync(temp), [])
  })

  test("켜진 런타임이 없으면 끝낸 시각을 적지 않아 나중에 켜면 그날 본다", async () => {
    const m = machine((home) => ({ engines: { colima: { endpoint: sock(home), up: false, cache: 30 * GB } } }))
    const off = await m.go()
    assert.deepEqual(off.lines, [])
    assert.equal(m.state(), null)
    m.engines.colima.up = true
    assert.equal((await m.go({ now: NOW + 60_000 })).prunes.length, 1)
  })

  test("docker 를 부르지 못하면 꺼진 것으로 넘기지 않고 실패로 남긴다", async () => {
    const m = machine({ docker: { code: 127, stderr: "spawn docker ENOENT" } })
    const r = await m.go()
    assert.deepEqual(r.lines, ["DOCKER-CACHE-FAIL docker context 목록을 읽지 못했다: spawn docker ENOENT"])
    assert.equal(m.state().failed_days, 1)
  })

  test("켜졌는지 확인하지 못한 런타임은 실패로 남기고, 켜진 다른 런타임은 줄인다", async () => {
    const infos: [Partial<RunResult>, RegExp][] = [
      [{ code: 124, timedOut: true }, /Colima 프로필 default: 켜져 있는지 확인하지 못했다: 시간 안에 끝나지 않았다/],
      [{ code: 1, stderr: "permission denied while trying to connect to the Docker daemon socket" }, /확인하지 못했다: permission denied/],
    ]
    for (const [info, line] of infos) {
      const m = machine((home) => ({
        engines: { colima: { endpoint: sock(home), info: () => info, cache: 90 * GB }, orbstack: { endpoint: `unix://${home}/.orbstack/run/docker.sock`, cache: 30 * GB } },
      }))
      const r = await m.go()
      assert.deepEqual(r.prunes, [m.prune("orbstack")])
      assert.match(r.lines.join("\n"), line)
      assert.equal(m.state().failed_days, 1)
    }
  })

  test("처음 물었을 때만 응답이 늦은 런타임은 다시 물어 그 자리에서 줄인다", async () => {
    let asked = 0
    const m = machine((home) => ({ engines: { colima: { endpoint: sock(home), cache: 30 * GB, info: () => (++asked === 1 ? { code: 124, timedOut: true } : {}) } } }))
    const r = await m.go()
    assert.equal(asked, 2)
    assert.deepEqual(r.prunes, [m.prune("colima")])
    assert.equal(m.state().failed_days, 0)
  })

  test("한 런타임이 실패해도 다음 런타임을 줄인다", async () => {
    const m = machine((home) => ({
      engines: { "desktop-linux": { endpoint: `unix://${home}/.docker/run/docker.sock`, cache: "broken" }, orbstack: { endpoint: `unix://${home}/.orbstack/run/docker.sock`, cache: 30 * GB } },
    }))
    const r = await m.go()
    assert.deepEqual(r.prunes, [m.prune("orbstack")])
    assert.equal(m.state().failed_days, 1)
  })
})

describe("이미지 빌드", () => {
  const BUILD = "  900 docker buildx build -t x .\n"

  test("빌드가 도는 중이면 Docker 명령을 보내지 않고 시각도 적지 않아 다음 틱이 다시 본다", async () => {
    const m = machine()
    m.setup.ps = () => BUILD
    const r = await m.go()
    assert.deepEqual(r.calls, [["ps", "-axo", "pid=,command="]])
    assert.match(r.lines.join("\n"), /^DOCKER-CACHE-SKIP 이미지 빌드가 돌고 있다/)
    assert.equal(m.state(), null)
    m.setup.ps = () => ""
    assert.equal((await m.go({ now: NOW + 60_000 })).prunes.length, 1)
  })

  test("크기를 본 뒤 빌드가 시작돼도 지우지 않고 회수도 하지 않는다", async () => {
    const m = machine({ colima: { disk: 60 * GIB, used: 29 * GIB } })
    let looked = 0
    m.setup.ps = () => (++looked === 1 ? "" : BUILD)
    const r = await m.go()
    assert.deepEqual(r.prunes, [])
    assert.equal(r.calls.some(isTrim), false)
    assert.equal(m.state(), null)
  })

  test("한 런타임이 실패하고 다른 런타임은 빌드 때문에 미뤘으면 그날은 끝내 실패를 틱마다 되풀이하지 않는다", async () => {
    const m = machine((home) => ({
      engines: { "desktop-linux": { endpoint: `unix://${home}/.docker/run/docker.sock`, cache: "broken" }, orbstack: { endpoint: `unix://${home}/.orbstack/run/docker.sock`, cache: 30 * GB } },
    }))
    let looked = 0
    m.setup.ps = () => (++looked === 1 ? "" : BUILD)
    const r = await m.go()
    assert.deepEqual(r.prunes, [])
    assert.match(r.lines.join("\n"), /DOCKER-CACHE-SKIP .*다음 날 다시 본다/)
    assert.equal(m.state().failed_days, 1)
    assert.deepEqual((await m.go({ now: NOW + 60_000 })).calls, [])
  })

  test("orch 의 Docker 빌드 자리를 다른 빌드가 쥐었으면 기다리지 않고 미룬다", async () => {
    const m = machine()
    const slot = join(m.machineDir, "docker-build-slot")
    mkdirSync(slot, { recursive: true })
    // 이 테스트의 부모 프로세스가 자리를 쥔 것으로 둔다
    writeFileSync(join(slot, `${process.ppid}.json`), JSON.stringify({ pid: process.ppid, ticket: 1, exclusive: true, held: true, slots: 1 }))
    const r = await m.go()
    assert.deepEqual(r.prunes, [])
    assert.equal(m.state(), null)
    assert.deepEqual(readdirSync(slot), [`${process.ppid}.json`], "자기 등록을 남겼다")
  })

  test("지우는 동안 작업과 명령이 함께 잠금과 빌드 자리를 쥐고, 끝나면 놓는다", async () => {
    let held: unknown
    const m = machine((home) => ({
      engines: {
        colima: {
          endpoint: sock(home),
          cache: 30 * GB,
          prune: () => {
            held = [process.pid, COMMAND_PID].map((pid) => JSON.parse(readFileSync(join(m.machineDir, "docker-build-slot", `${pid}.json`), "utf8")).held)
            const holders = JSON.parse(readFileSync(join(m.machineDir, "docker-cache.lock", "holders"), "utf8"))
            assert.deepEqual(
              holders.map((row: { pid: number; group?: string }) => [row.pid, row.group]),
              [
                [process.pid, undefined],
                [COMMAND_PID, "prune -f --max-used-space 20000000000"],
              ],
            )
            return null
          },
        },
      },
    }))
    await m.go()
    assert.deepEqual(held, [true, true])
    assert.deepEqual(readdirSync(join(m.machineDir, "docker-build-slot")), [])
  })

  test("빌드인지 마지막으로 본 뒤에는 다른 조회 없이 바로 지운다", async () => {
    const r = await machine().go()
    const at = r.calls.findIndex((argv) => argv.includes("prune") && !argv.includes("--help"))
    assert.deepEqual(r.calls[at - 1], ["ps", "-axo", "pid=,command="])
  })

  // 신호와 ps 가 보는 프로세스. live 의 음수는 그 그룹에 프로세스가 있다는 뜻이고, state 는 그 그룹에 남은 프로세스의 상태다
  function processes(...pids: number[]) {
    const table = {
      live: new Set([process.pid, process.ppid, ...pids]),
      state: "S",
      // 시계가 앞으로 맞춰진 Linux 처럼 시작 시각이 등록보다 늦게 나온다
      later: new Date(Date.now() + DAY).toString().replace(/^(\w+ \w+) 0?(\d+) (\d{4}) ([\d:]+).*$/, "$1 $2 $4 $3"),
      signal(pid: number) {
        if (!table.live.has(pid)) throw Object.assign(new Error("ESRCH"), { code: "ESRCH" })
      },
      ps(argv: string[]): string {
        // -ww 가 없으면 ps 가 긴 명령줄을 잘라 산 명령을 끝난 것으로 볼 수 있다
        if (argv.includes("pgid=,stat=,command=")) assert.ok(argv.includes("-ww"))
        if (argv.includes("pgid=,stat=,command=")) return `${COMMAND_PID} ${table.state} /x/docker builder prune -f --max-used-space 20000000000\n`
        if (argv.includes("lstart=")) return table.later
        return argv.some((arg) => arg.includes("lstart=")) ? [DEAD_PID, COMMAND_PID].map((pid) => `${pid} ${table.later} node x\n`).join("") : ""
      },
    }
    return table
  }

  test("작업만 죽으면 지우는 명령의 그룹이 빌 때까지 다음 작업도 기다리던 빌드도 시작하지 않고, 비면 시작한다", async () => {
    const m = machine()
    // 시작 값은 시계를 따라가지 않는 /proc 에서 읽는다
    const proc = join(m.root, "proc")
    mkdirSync(join(proc, "sys/kernel/random"), { recursive: true })
    writeFileSync(join(proc, "sys/kernel/random/boot_id"), "boot-1\n")
    for (const pid of [process.pid, DEAD_PID, COMMAND_PID]) {
      mkdirSync(join(proc, String(pid)))
      writeFileSync(join(proc, String(pid), "stat"), `${pid} (x) S ${Array(18).fill(0).join(" ")} 4242 0`)
    }
    m.setup.env = { ORCH_MEMORY_ROOT: m.root }
    const slotDir = join(m.machineDir, "docker-build-slot")
    const lock = join(m.machineDir, "docker-cache.lock")
    let left: { owner: string; holders: string; job: string; command: string } | undefined
    m.setup.running = async () => {
      const read = (...path: string[]) => readFileSync(join(...path), "utf8")
      left ??= { owner: read(lock, "owner"), holders: read(lock, "holders"), job: read(slotDir, `${process.pid}.json`), command: read(slotDir, `${COMMAND_PID}.json`) }
    }
    await m.go()
    assert.ok(left)
    // SIGKILL 로 죽은 작업이 남긴 그대로다. 이 테스트의 pid 는 살아 있어 다른 pid 로 바꿔 적는다
    mkdirSync(lock)
    writeFileSync(join(lock, "owner"), left.owner.replace(/^\d+/, String(DEAD_PID)))
    writeFileSync(join(lock, "holders"), left.holders.replace(`"pid":${process.pid},`, `"pid":${DEAD_PID},`))
    writeFileSync(join(slotDir, `${DEAD_PID}.json`), JSON.stringify({ ...JSON.parse(left.job), pid: DEAD_PID }))
    writeFileSync(join(slotDir, `${COMMAND_PID}.json`), left.command)
    m.engines.colima.cache = 50 * GB
    const table = processes(DEAD_PID, COMMAND_PID, -COMMAND_PID)
    m.setup.ps = (argv) => table.ps(argv)
    const ps = (argv: string[]) => ({ code: 0, stdout: table.ps(argv), stderr: "", timedOut: false })
    const saved = process.env.ORCH_MEMORY_ROOT
    const free = async <T>(action: () => Promise<T>) => {
      process.env.ORCH_MEMORY_ROOT = m.root
      try {
        return await withRun(ps, () => withLocker(async (_file, fn) => fn(), action))
      } finally {
        if (saved === undefined) delete process.env.ORCH_MEMORY_ROOT
        else process.env.ORCH_MEMORY_ROOT = saved
      }
    }
    await withPidTable(table, async () => {
      const build = new Queue(slotDir, 1, { pid: process.ppid, command: "docker build ." })
      await free(() => build.register(true))
      const blocked = async (why: string, entries: number[]) => {
        assert.equal(await free(() => build.claim()), false, why)
        assert.deepEqual(readdirSync(slotDir).sort(), [process.ppid, ...entries].map((pid) => `${pid}.json`).sort(), why)
        const during = await m.go({ now: NOW + 2 * DAY })
        assert.deepEqual([during.calls.filter((argv) => argv[0] !== "ps"), during.lines], [[], []], why)
      }
      await blocked("작업과 명령이 산 동안", [DEAD_PID, COMMAND_PID])
      table.live.delete(DEAD_PID)
      await blocked("작업만 죽은 동안", [COMMAND_PID])
      table.live.delete(COMMAND_PID)
      await blocked("docker 래퍼도 죽고 진짜 docker 만 남은 동안", [COMMAND_PID])
      table.state = "Z"
      assert.equal(await free(() => build.claim()), true)
      await free(() => build.cleanup())
      table.live.delete(-COMMAND_PID)
      assert.equal((await m.go({ now: NOW + 2 * DAY })).prunes.length, 1)
    })
  })

  test("작업이 산 동안 래퍼가 먼저 끝나면, 진짜 docker 가 끝날 때까지 잠금과 빌드 자리를 쥔 채 기다린 뒤 크기를 다시 잰다", async () => {
    const m = machine()
    const table = processes()
    let asked = 0
    m.setup.running = async () => void table.live.add(-COMMAND_PID)
    m.setup.ps = (argv) => {
      if (argv.includes("pgid=,stat=,command=")) {
        asked += 1
        assert.ok(existsSync(join(m.machineDir, "docker-cache.lock", "holders")))
        assert.ok(existsSync(join(m.machineDir, "docker-build-slot", `${COMMAND_PID}.json`)))
        assert.equal(m.calls.at(-2)?.includes("prune"), true, "명령이 남았는데 다음 명령을 보냈다")
        table.live.delete(-COMMAND_PID)
      }
      return table.ps(argv)
    }
    const r = await withPidTable(table, () => m.go())
    assert.equal(asked, 1)
    assert.equal(r.prunes.length, 1)
    assert.equal(existsSync(join(m.machineDir, "docker-cache.lock")), false)
    assert.deepEqual(readdirSync(join(m.machineDir, "docker-build-slot")), [])
  })

  test("시간을 넘겨 끊었는데 그룹이 남았으면 그룹 전체에 KILL 을 보낸다. 그 번호를 다른 프로세스가 다시 썼으면 보내지 않는다", async (t) => {
    const kills: unknown[][] = []
    const table = processes()
    t.mock.method(process, "kill", (...args: unknown[]) => {
      kills.push(args)
      table.live.delete(-COMMAND_PID)
      return true
    })
    for (const [reused, sent] of [
      [false, [[-COMMAND_PID, "SIGKILL"]]],
      [true, []],
    ] as const) {
      const m = machine()
      const proc = join(m.root, "proc")
      const stat = (ticks: number) => writeFileSync(join(proc, String(COMMAND_PID), "stat"), `${COMMAND_PID} (x) S ${Array(18).fill(0).join(" ")} ${ticks} 0`)
      for (const dir of ["sys/kernel/random", String(COMMAND_PID)]) mkdirSync(join(proc, dir), { recursive: true })
      writeFileSync(join(proc, "sys/kernel/random/boot_id"), "boot-1\n")
      stat(4242)
      m.setup.env = { ORCH_MEMORY_ROOT: m.root }
      m.setup.ps = (argv) => table.ps(argv)
      m.engines.colima.prune = () => ({ code: 124, timedOut: true })
      m.setup.running = async () => {
        table.live.add(-COMMAND_PID)
        if (reused) {
          table.live.add(COMMAND_PID)
          stat(4243)
        }
      }
      kills.length = 0
      await withPidTable(table, () => m.go())
      assert.deepEqual(kills, sent)
    }
  })

  test("남은 그룹은 줄이기의 시간 제한까지만 기다리고, 끝낸 뒤에도 남으면 10초 뒤 그만둔다", () => {
    const pick = ({ limitMs, graceMs }: ReturnType<typeof groupWait>) => [limitMs, graceMs]
    assert.deepEqual(pick(groupWait(false, 60_000)), [29 * 60_000, 10_000])
    assert.deepEqual(pick(groupWait(true, 60_000)), [0, 10_000])
  })

  // 테스트가 프로세스를 띄우지 않아(test-speed DECISION20) 지킴이의 동작은 글로만 고정한다. 바꿀 때는 래퍼를 먼저 죽이고 진짜 명령이 끝나는지 직접 돌려 본다
  test("지킴이는 다른 그룹에서 명령의 그룹이 빌 때까지 쉰 시간으로 제한을 재고, 넘으면 그룹 전체를 끝낸다", () => {
    const guard = /if \(\$guard == 0\) \{(.*?exit 0;) \}/.exec(WAITER)?.[1] ?? ""
    const steps = ["setpgrp(0, 0)", "while (kill(0, -$main))", "$limit <= 0", 'kill("KILL", -$main)', "select(undef, undef, undef, 0.5); $limit -= 0.5"]
    const at = steps.map((step) => WAITER.indexOf(step))
    assert.ok(guard !== "" && at[0] > WAITER.indexOf("$guard == 0"), WAITER)
    assert.deepEqual(
      at,
      at.filter((index) => index >= 0).sort((a, b) => a - b),
      steps.join(" / "),
    )
    assert.equal(/\b(?:local|gm)?time\b|getppid/.test(WAITER), false)
  })

  test("크기를 재기 전부터 작업의 시작 값을 잠금에 적어 둔다", async () => {
    const m = machine()
    const seen: unknown[] = []
    m.setup.ps = (argv) => {
      if (argv.includes("pid=,command=")) seen.push(JSON.parse(readFileSync(join(m.machineDir, "docker-cache.lock", "holders"), "utf8"))[0].pid)
      return ""
    }
    await m.go()
    assert.deepEqual(seen, [process.pid, process.pid])
  })

  test("마지막으로 볼 때 옛 빌더의 다른 이름(image build, builder build)이 돌고 있어도 미룬다", async () => {
    for (const command of ["docker image build -t x .", "docker builder build ."]) {
      const m = machine()
      let looked = 0
      m.setup.ps = () => (++looked === 1 ? "" : `  900 ${command}\n`)
      const r = await m.go()
      assert.deepEqual(r.prunes, [], command)
      assert.match(r.lines.join("\n"), /^DOCKER-CACHE-SKIP 이미지 빌드가 돌고 있다/)
      assert.equal(m.state(), null)
    }
  })

  test("프로세스 목록을 읽지 못하면 지우지 않는다", async () => {
    const m = machine()
    m.setup.ps = () => {
      throw new Error("ps 실패")
    }
    const r = await m.go()
    assert.deepEqual(r.prunes, [])
    assert.match(r.lines.join("\n"), /DOCKER-CACHE-FAIL ps 실패/)
  })
})

describe("회수", () => {
  test("줄인 것이 없어도 디스크 파일과 사용량의 차이가 기준보다 크면 회수하고 알린다", async () => {
    const m = machine((home) => ({ engines: { colima: { endpoint: sock(home), cache: GB } }, colima: { disk: 90 * GIB, used: 31 * GIB } }))
    const r = await m.go()
    assert.deepEqual(r.prunes, [])
    assert.equal(r.calls.filter(isTrim).length, 1)
    assert.deepEqual(m.notices(), ["DOCKER-CACHE Colima 프로필 default: VM 디스크 파일을 62.3GB 줄여 맥으로 돌려줬다"])
  })

  test("줄였으면 차이가 기준보다 작아도 회수한다", async () => {
    const m = machine({ colima: { disk: 40 * GIB, used: 37 * GIB } })
    assert.equal((await m.go()).calls.filter(isTrim).length, 1)
  })

  test("차이가 줄지 않으면 정해진 횟수만 다시 하고 끝낸다", async () => {
    const m = machine((home) => ({ engines: { colima: { endpoint: sock(home), cache: GB } }, colima: { disk: 90 * GIB, used: 31 * GIB, trim: "stuck" } }))
    const r = await m.go()
    assert.equal(r.calls.filter(isTrim).length, 4)
    assert.deepEqual(m.notices(), [])
    assert.equal(m.state().failed_days, 0)
  })

  test("회수가 실패해도 줄인 양은 알린다", async () => {
    const m = machine({ colima: { disk: 60 * GIB, used: 29 * GIB, trim: "fail" } })
    const r = await m.go()
    assert.deepEqual(m.notices(), [`DOCKER-CACHE Colima 프로필 default: ${cutText("11.0GB", "19.0GB")}`])
    assert.match(r.lines.join("\n"), /DOCKER-CACHE-FAIL .*fstrim 실패/)
    assert.equal(m.state().failed_days, 1)
  })
})

describe("하루 한 번", () => {
  test("끈 설정과 없는 설정에서는 명령도 잠금도 상태 파일도 없다", async () => {
    for (const limit of [false, undefined]) {
      const m = machine({ limit })
      const r = await m.go()
      assert.deepEqual(r.calls, [])
      assert.deepEqual(r.lines, [])
      assert.equal(m.state(), null)
    }
  })

  test("여러 저장소의 루프가 동시에 띄워도 한 번만 지운다", async () => {
    const m = machine()
    const r = await m.go({ times: 4, repos: [m.root, join(m.root, "other")] })
    assert.equal(r.prunes.length, 1)
    assert.equal(m.notices().length, 1)
    // 다시 넘쳐도 하루 안에는 명령을 보내지 않는다
    m.engines.colima.cache = 50 * GB
    assert.deepEqual((await m.go({ now: NOW + DAY - 1 })).calls, [])
    assert.equal((await m.go({ now: NOW + DAY })).prunes.length, 1)
  })

  test("상한을 바꾸면 하루를 기다리지 않는다", async () => {
    const m = machine()
    await m.go()
    m.limit(1.5)
    assert.deepEqual((await m.go({ now: NOW + 1000 })).prunes, [m.prune("colima", "--max-used-space", 1.5 * GB)])
  })

  test("도중에 죽은 작업의 잠금은 다음 작업을 막지 않고, 산 작업의 잠금은 넘겨받지 않는다", async () => {
    const m = machine()
    const lock = join(m.machineDir, "docker-cache.lock")
    mkdirSync(lock, { recursive: true })
    writeFileSync(join(lock, "owner"), "99999999 dead-token")
    assert.equal((await m.go()).prunes.length, 1)
    assert.equal(existsSync(lock), false)
    mkdirSync(lock)
    writeFileSync(join(lock, "owner"), `${process.pid} live-token`)
    const r = await m.go({ now: NOW + 2 * DAY })
    assert.deepEqual(r.calls, [])
    assert.deepEqual(r.lines, [])
  })
})

describe("실패 알림", () => {
  test("사흘 이어지면 한 번만 알리고, 풀렸다가 다시 사흘 이어지면 또 알린다", async () => {
    const m = machine((home) => ({ engines: { colima: { endpoint: sock(home), cache: "broken" } } }))
    const stuck = () => m.notices().filter((line) => line.startsWith("DOCKER-CACHE-STUCK "))
    for (const [day, count] of [0, 0, 1, 1, 1].entries()) {
      const r = await m.go({ now: NOW + day * DAY })
      assert.equal(r.lines.filter((line) => line.startsWith("DOCKER-CACHE-FAIL ")).length, 1)
      assert.equal(stuck().length, count, `${day + 1}일째`)
    }
    assert.match(stuck()[0], /3일째 실패한다\. Colima 프로필 default: 빌드 캐시의 크기를 읽지 못해/)
    m.engines.colima.cache = GB
    await m.go({ now: NOW + 5 * DAY })
    assert.equal(m.state().failed_days, 0)
    m.engines.colima.cache = "broken"
    for (const day of [6, 7, 8, 9]) await m.go({ now: NOW + day * DAY })
    assert.equal(stuck().length, 2)
  })

  test("알림을 받을 Run 이 없으면 로그에만 남기고, 알린 것으로 적지 않는다", async () => {
    const m = machine((home) => ({ engines: { colima: { endpoint: sock(home), cache: "broken" } }, run: null }))
    for (const day of [0, 1, 2]) await m.go({ now: NOW + day * DAY })
    assert.deepEqual(m.state(), { finished_at: NOW + 2 * DAY, limit_gb: 20, failed_days: 3, failure_told: false })
    assert.deepEqual(m.notices(), [])
  })

  test("하루 안에 다시 한 실패는 날수에 더하지 않는다", () => {
    const first = nextRun(null, 20, NOW, true)
    assert.equal(first.failed_days, 1)
    assert.equal(nextRun(first, 10, NOW + 1000, true).failed_days, 1)
    assert.equal(nextRun(first, 20, NOW + DAY, true).failed_days, 2)
    assert.equal(nextRun({ ...first, failed_days: 0 }, 10, NOW + 1000, true).failed_days, 1)
  })
})

test("인자가 틀리면 2 로 끝난다", async () => {
  for (const argv of [[], ["--repo"], ["--unknown"]]) assert.equal((await inProcess(() => main(argv))).code, 2)
})
