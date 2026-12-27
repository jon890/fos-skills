// 빌드 캐시 줄이기 작업을 main 으로 부른다. docker, colima, du, ps 는 상태를 가진 가짜(Machine)가 답하고 프로세스는 띄우지 않는다.
// machine-cleanup 의 함수가 띄우는 명령은 setHost 로, orch 의 명령은 run 가짜로 같은 상태에 닿는다. 받은 명령은 모두 calls 에 남는다.
import "../../tests/helpers/session-env.ts"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import type { SpawnSyncReturns } from "node:child_process"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, describe, test } from "node:test"
import { restoreHost, setHost } from "../../../machine-cleanup/scripts/io.ts"
import { inProcess } from "../../tests/helpers/in-process.ts"
import { repoGit } from "../../tests/helpers/repo-git.ts"
import { queuedNotices } from "../../tests/fixtures/queued-notices.ts"
import { withLocker } from "../lib/flock.ts"
import type { RunResult } from "../lib/proc.ts"
import { LIMIT_OPTIONS, main, nextRun, pruneArgs, pruneOptions, reclaimableBytes } from "./docker-cache-job.ts"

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

// info 는 켜졌는지 물었을 때의 실패다
type Engine = { endpoint: string; up?: boolean; info?: () => Partial<RunResult>; cache?: number | "broken"; help?: string; prune?: (args: string[]) => Partial<RunResult> | null; floor?: number }
type Setup = {
  limit?: unknown
  engines?: Record<string, Engine>
  colima?: { disk: number; used: number; trim?: "fail" | "stuck" }
  ps?: () => string
  docker?: Partial<RunResult>
  run?: string | null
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
  const calls: string[][] = []
  const ok = (stdout = ""): Partial<RunResult> => ({ stdout })
  const fail = (stderr: string): Partial<RunResult> => ({ code: 1, stderr })

  function docker(args: string[]): Partial<RunResult> {
    if (setup.docker) return setup.docker
    if (args[0] === "context" && args[1] === "ls") {
      return ok(
        Object.entries(engines)
          .map(([Name, { endpoint }]) => JSON.stringify({ Name, DockerEndpoint: endpoint }))
          .join("\n"),
      )
    }
    if (args[0] === "context" && args[1] === "inspect") return ok(`${engines[args[2]].endpoint}\n`)
    assert.equal(args[0], "--context", `context 를 지정하지 않은 명령: ${args.join(" ")}`)
    const engine = engines[args[1]] as Engine | undefined
    const rest = args.slice(2)
    if (!engine) return fail(`Failed to initialize: unable to resolve docker endpoint: context "${args[1]}": context not found: open /x/meta.json: no such file or directory`)
    if (engine.up === false) return fail(`Cannot connect to the Docker daemon at ${engine.endpoint}. Is the docker daemon running?`)
    if (rest[0] === "info") return engine.info?.() ?? ok()
    if (rest[0] === "system") {
      if (engine.cache === "broken") return ok("not json\n")
      const size = `${((engine.cache ?? 0) / GB).toFixed(2)}GB`
      return ok(`{"Type":"Images","Reclaimable":"90GB (99%)","Size":"90GB"}\n{"Type":"Build Cache","Reclaimable":"${size}","Size":"99GB"}\n`)
    }
    if (rest.join(" ") === "builder prune --help") return ok(engine.help ?? NEW_HELP)
    if (rest[0] === "builder" && rest[1] === "prune") {
      const answer = engine.prune?.(args)
      if (answer) return answer
      if (typeof engine.cache === "number") engine.cache = Math.min(engine.cache, Math.max(Number(args.at(-1)), engine.floor ?? 0))
      return ok("Total:\t10GB\n")
    }
    throw new Error(`모르는 docker 명령: ${args.join(" ")}`)
  }

  // timeoutMs 는 그 명령에 준 시간 제한이다
  function answer(argv: string[], timeoutMs: number | undefined): RunResult {
    calls.push(argv)
    assert.ok(timeoutMs && timeoutMs <= 30 * 60_000, `시간 제한이 없는 명령: ${argv.join(" ")}`)
    const [bin, ...args] = argv
    let done: Partial<RunResult>
    if (bin === "docker") done = docker(args)
    else if (bin === "ps") done = ok(setup.ps?.() ?? "")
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
        { env: { HOME: home, ORCH_DIR: orch, ORCH_MACHINE_DIR: machineDir, ORCH_MACHINE_CONFIG: config }, now, runner: repoGit((argv, opts) => answer(argv, opts?.timeoutMs ?? RUN_DEFAULT_MS)) },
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
  return { root, home, machineDir, engines, vm, calls, go, state, notices, limit, setup }
}

const expected = (context: string, option = "--max-used-space", bytes = 20 * GB) => ["docker", "--context", context, "builder", "prune", "-f", "--builder", context, option, String(bytes)]
const isTrim = (argv: string[]) => argv[0] === "colima" && argv.includes("sh")

describe("줄이기", () => {
  test("상한을 넘으면 그 context 의 캐시를 상한까지만 줄이고 회수한 뒤 양을 한 줄로 알린다", async () => {
    const m = machine({ colima: { disk: 60 * GIB, used: 29 * GIB } })
    const r = await m.go()
    assert.deepEqual(r.prunes, [expected("colima")])
    assert.equal(m.engines.colima.cache, 20 * GB)
    const text = "DOCKER-CACHE Colima 프로필 default: 빌드 캐시 10.0GB 를 지웠다. VM 디스크 파일을 32.2GB 줄여 맥으로 돌려줬다"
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
    const allowed = /^(?:docker (?:context (?:ls|inspect)|--context \S+ (?:info$|system df|builder prune))|colima ssh |du |ps )/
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
    assert.deepEqual(m.notices(), ["DOCKER-CACHE Colima 프로필 default: 빌드 캐시 4.0GB 를 지웠다"])
    assert.equal(m.state().failed_days, 1)
  })
})

describe("상한 옵션", () => {
  const cases: [string, string, string[]][] = [
    ["새 buildx", NEW_HELP, ["--builder", "colima", "--max-used-space"]],
    ["--max-used-space 가 없는 buildx", MIDDLE_HELP, ["--builder", "colima", "--reserved-space"]],
    ["buildx 없이 도는 docker", OLD_HELP, ["--keep-storage"]],
  ]
  for (const [name, help, tail] of cases) {
    test(`${name} 의 도움말에 있는 상한 옵션을 쓴다`, async () => {
      const m = machine((home) => ({ engines: { colima: { endpoint: sock(home), cache: 30 * GB, help } } }))
      assert.deepEqual((await m.go()).prunes, [["docker", "--context", "colima", "builder", "prune", "-f", ...tail, String(20 * GB)]])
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
    assert.deepEqual((await old.go()).prunes, [expected("colima"), expected("colima", "--reserved-space")])
    assert.equal(old.state().failed_days, 0)
    const broken = machine((home) => ({ engines: { colima: { endpoint: sock(home), cache: 30 * GB, prune: refuse("ERROR: connection reset\n") } } }))
    const r = await broken.go()
    assert.deepEqual(r.prunes, [expected("colima")])
    assert.match(r.lines.join("\n"), /DOCKER-CACHE-FAIL .*ERROR: connection reset/)
  })

  test("지우는 명령에는 늘 1GB 이상의 십진 바이트 상한이 있고 -a 가 없다. 그렇지 않은 값이면 만들지 않는다", () => {
    for (const option of LIMIT_OPTIONS)
      for (const builder of [true, false]) {
        const args = pruneArgs("c", option, 1.5 * GB, builder)
        assert.deepEqual(args.slice(-2), [option, "1500000000"])
        assert.equal(args.includes("-a") || args.includes("--all"), false)
      }
    for (const bytes of [0, -1, 1, GB - 1, Number.NaN, Number.POSITIVE_INFINITY, 1e21, 2 ** 53, GB + 0.5])
      assert.throws(() => pruneArgs("c", "--keep-storage", bytes, false), /상한이 틀려 지우지 않는다/, String(bytes))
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
    assert.deepEqual(pruneOptions(NEW_HELP), { limits: ["--max-used-space", "--reserved-space"], builder: true })
    // 설명 글에 나온 이름은 옵션이 아니다
    assert.deepEqual(pruneOptions("Flag --keep-storage is gone, use --max-used-space\n"), { limits: [], builder: false })
    assert.equal(reclaimableBytes('{"Type":"Build Cache","Reclaimable":"29.03GB"}'), 29.03 * GB)
    assert.equal(reclaimableBytes('{"Type":"Build Cache","Reclaimable":"1.5GB (50%)"}'), 1.5 * GB)
    assert.equal(reclaimableBytes('{"Type":"Images","Reclaimable":"29GB"}'), null)
    assert.equal(reclaimableBytes('{"Type":"Build Cache"}'), null)
    assert.equal(reclaimableBytes(""), null)
  })
})

describe("대상", () => {
  test("꺼진 런타임과 이 맥 밖의 엔진은 크기도 보지 않고, 켜진 런타임은 저마다의 context 로 줄인다", async () => {
    const m = machine((home) => ({
      engines: {
        colima: { endpoint: sock(home), up: false, cache: 90 * GB },
        "desktop-linux": { endpoint: `unix://${home}/.docker/run/docker.sock`, cache: 50 * GB },
        prod: { endpoint: "ssh://deploy@prod.example.com", cache: 90 * GB },
        lab: { endpoint: "tcp://10.0.0.5:2376", cache: 90 * GB },
        rancher: { endpoint: `unix://${home}/.rd/docker.sock`, cache: 40 * GB },
      },
    }))
    const r = await m.go()
    assert.deepEqual(r.prunes, [expected("desktop-linux"), expected("rancher")])
    assert.equal(
      r.calls.some((argv) => argv.includes("prod") || argv.includes("lab")),
      false,
      "이 맥 밖의 엔진에 명령을 보냈다",
    )
    assert.deepEqual(
      r.calls.filter((argv) => argv.includes("colima")).map((argv) => argv.join(" ")),
      ["docker --context colima info", "docker --context colima info"],
    )
    assert.equal(r.calls.some(isTrim), false, "회수 명령이 없는 런타임은 넘어간다")
    assert.deepEqual(m.notices(), ["DOCKER-CACHE Docker Desktop: 빌드 캐시 30.0GB 를 지웠다, 알 수 없는 런타임: 빌드 캐시 20.0GB 를 지웠다"])
  })

  test("지우기 직전에 context 가 이 컴퓨터의 소켓이 아니면 지우지 않는다", async () => {
    const m = machine((home) => ({ engines: { colima: { endpoint: sock(home), cache: 30 * GB } } }))
    // 크기를 본 뒤 빌드를 다시 확인하는 사이에 바뀐다
    let looked = 0
    m.setup.ps = () => {
      looked += 1
      if (looked === 2) m.engines.colima.endpoint = "ssh://deploy@prod.example.com"
      return ""
    }
    const r = await m.go()
    assert.equal(looked, 2)
    assert.deepEqual(r.prunes, [])
    assert.match(r.lines.join("\n"), /이 컴퓨터의 소켓이 아니어서 지우지 않는다/)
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
      assert.deepEqual(r.prunes, [expected("orbstack")])
      assert.match(r.lines.join("\n"), line)
      assert.equal(m.state().failed_days, 1)
    }
  })

  test("처음 물었을 때만 응답이 늦은 런타임은 다시 물어 그 자리에서 줄인다", async () => {
    let asked = 0
    const m = machine((home) => ({ engines: { colima: { endpoint: sock(home), cache: 30 * GB, info: () => (++asked === 1 ? { code: 124, timedOut: true } : {}) } } }))
    const r = await m.go()
    assert.equal(asked, 2)
    assert.deepEqual(r.prunes, [expected("colima")])
    assert.equal(m.state().failed_days, 0)
  })

  test("한 런타임이 실패해도 다음 런타임을 줄인다", async () => {
    const m = machine((home) => ({
      engines: { "desktop-linux": { endpoint: `unix://${home}/.docker/run/docker.sock`, cache: "broken" }, orbstack: { endpoint: `unix://${home}/.orbstack/run/docker.sock`, cache: 30 * GB } },
    }))
    const r = await m.go()
    assert.deepEqual(r.prunes, [expected("orbstack")])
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

  test("지우는 동안 빌드 자리를 쥐고 끝나면 놓는다", async () => {
    let held: unknown
    const m = machine((home) => ({
      engines: {
        colima: {
          endpoint: sock(home),
          cache: 30 * GB,
          prune: () => {
            held = JSON.parse(readFileSync(join(m.machineDir, "docker-build-slot", `${process.pid}.json`), "utf8")).held
            return null
          },
        },
      },
    }))
    await m.go()
    assert.equal(held, true)
    assert.deepEqual(readdirSync(join(m.machineDir, "docker-build-slot")), [])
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
    assert.deepEqual(m.notices(), ["DOCKER-CACHE Colima 프로필 default: 빌드 캐시 10.0GB 를 지웠다"])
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
    assert.deepEqual((await m.go({ now: NOW + 1000 })).prunes, [expected("colima", "--max-used-space", 1.5 * GB)])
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
