// docker-slot.ts 와 docker-gate.ts 의 main 을 함수로 부른다. 프로세스를 띄우지 않는다.
//   ps, docker, sleep 은 lib/proc.ts 의 run 을 가로챈 가짜 실행기가 답한다. 대기열 자체(차례, 신호, 자리 반납)는 heavy-slot.spec.ts 가 본다.

import assert from "node:assert/strict"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, test } from "node:test"
import { main as orch } from "../../bin/orch.ts"
import { throughEntry } from "../../tests/helpers/entry-start.ts"
import { inProcess } from "../../tests/helpers/in-process.ts"
import type { RunResult } from "../lib/proc.ts"
import { isBuild } from "../lib/machine/docker-build.ts"
import { main as dockerGate } from "./docker-gate.ts"
import type { GateSettings } from "./docker-gate.ts"
import { main as dockerSlot } from "./docker-slot.ts"

const ok = (stdout: string): RunResult => ({ code: 0, stdout, stderr: "", timedOut: false })
const fail = (stderr: string): RunResult => ({ code: 125, stdout: "", stderr, timedOut: false })
const GIB_KB = 1024 * 1024

const room = (diskGb: number, memGb: number) =>
  ok(
    `Filesystem           1024-blocks    Used Available Capacity Mounted on\noverlay              102624184  68256636  ${diskGb * GIB_KB}  70% /\nMemTotal:       16342464 kB\nMemAvailable:    ${memGb * GIB_KB} kB\n`,
  )

// rooms 와 ps 는 차례로 낼 답이다. 마지막 값은 계속 낸다. sleep 은 쉴 때마다 낼 답이다
// onRun 은 명령을 부를 때마다 그 이름으로 부른다
async function gate({
  rooms = [room(30, 8)],
  ps = [""],
  sleep = ok(""),
  settings = {},
  onRun = () => {},
}: { rooms?: RunResult[]; ps?: (string | RunResult)[]; sleep?: RunResult; settings?: Partial<GateSettings>; onRun?: (name: string) => void } = {}) {
  const probes: string[][] = []
  let sleeps = 0
  const next = <T>(queue: T[]): T => (queue.length > 1 ? (queue.shift() as T) : queue[0])
  const result = await inProcess(() => dockerGate(JSON.stringify({ minDiskGb: 20, minMemGb: 2, waitSec: 60, globals: [], ...settings })), {
    runner: (argv, _opts, refuse) => {
      onRun(argv[0])
      if (argv[0] === "ps") {
        const listed = next(ps)
        return typeof listed === "string" ? ok(listed) : listed
      }
      if (argv[0] === "docker") {
        probes.push(argv)
        return next(rooms)
      }
      if (argv[0] === "sleep") {
        sleeps += 1
        return sleep
      }
      return refuse(argv)
    },
  })
  return { ...result, probes, sleeps }
}

describe("docker-gate: 빌드를 시작하기 전에 공유 Docker VM 의 여유를 확인한다", () => {
  test("디스크와 메모리가 기준 이상이면 기다리지 않고 통과한다", async () => {
    const r = await gate({ rooms: [room(20, 2)] })
    assert.deepEqual([r.code, r.sleeps], [0, 0], r.stderr)
    assert.match(r.stderr, /통과\. 디스크 여유 20\.0GB, 메모리 여유 2\.0GB/)
  })

  test("디스크가 모자라면 기다렸다가 여유가 생긴 뒤 통과한다", async () => {
    const r = await gate({ rooms: [room(4, 8), room(25, 8)] })
    assert.deepEqual([r.code, r.sleeps], [0, 1], r.stderr)
    assert.match(r.stderr, /기다린다\. Docker VM 의 여유가 모자라다\. 디스크 여유 4\.0GB/)
  })

  test("메모리가 끝까지 모자라면 124 로 끝나 빌드를 시작하지 않고 필요한 값을 알린다", async () => {
    const r = await gate({ rooms: [room(30, 3)], settings: { minMemGb: 6 } })
    assert.deepEqual([r.code, r.sleeps], [124, 2], r.stderr)
    assert.match(r.stderr, /빌드하지 않는다.*메모리 여유 3\.0GB\(필요: 디스크 20GB, 메모리 6GB\)/)
  })

  test("Docker 가 느려 여유를 재는 데 오래 걸리면 그 시간도 기다린 시간에 넣어 --wait 안에 끝난다", async (t) => {
    let clock = 0
    t.mock.method(performance, "now", () => clock)
    const slow = room(5, 8)
    const rooms = Array.from({ length: 200 }, () => slow)
    const r = await gate({ rooms, settings: { waitSec: 600 }, onRun: (name) => (clock += name === "docker" ? 100_000 : name === "sleep" ? 30_000 : 0) })
    assert.equal(r.code, 124, r.stderr)
    assert.ok(clock <= 900_000, `600초를 넘겨 ${clock / 1000}초를 기다렸다`)
  })

  test("컴퓨터가 바빠 sleep 이 늦게 끝나면 실제로 쉰 시간을 세어 --wait 안에 끝난다", async (t) => {
    let clock = 0
    t.mock.method(performance, "now", () => clock)
    const r = await gate({ rooms: [room(5, 8)], settings: { waitSec: 120 }, onRun: (name) => (clock += name === "sleep" ? 60_000 : 0) })
    assert.deepEqual([r.code, r.sleeps], [124, 2], r.stderr)
  })

  test("쉬거나 여유를 재는 동안 컴퓨터가 잠들었다 깨도 잠든 시간은 세지 않아 --wait 만큼 기다린다", async (t) => {
    let clock = 0
    t.mock.method(performance, "now", () => clock)
    const rooms = Array.from({ length: 200 }, () => room(5, 8))
    const asleep = await gate({ rooms, settings: { waitSec: 120 }, onRun: (name) => (clock += name === "sleep" ? 930_000 : 0) })
    assert.deepEqual([asleep.code, asleep.sleeps], [124, 4], asleep.stderr)
    const probing = await gate({ rooms, settings: { waitSec: 120 }, onRun: (name) => (clock += name === "sleep" ? 30_000 : name === "docker" ? 900_000 : 0) })
    assert.deepEqual([probing.code, probing.sleeps], [124, 4], probing.stderr)
  })

  test("디스크가 가득 차 확인용 컨테이너도 만들지 못하면 여유 0 으로 보고 기다린다", async () => {
    const r = await gate({ rooms: [fail("docker: failed to extract layer: no space left on device"), room(30, 8)] })
    assert.deepEqual([r.code, r.sleeps], [0, 1], r.stderr)
    assert.match(r.stderr, /디스크 여유 0\.0GB, 메모리 여유 모름/)
  })

  test("기준을 0 으로 낮춰도 디스크가 가득 차 여유를 재지 못했으면 기다린다", async () => {
    const r = await gate({ rooms: [fail("no space left on device"), room(1, 1)], settings: { minDiskGb: 0, minMemGb: 0 } })
    assert.deepEqual([r.code, r.sleeps], [0, 1], r.stderr)
  })

  test("프로세스 목록을 읽지 못하면 다른 빌드가 없다고 보지 않고 실패한다", async () => {
    const r = await gate({ ps: [fail("ps: broken")] })
    assert.deepEqual([r.code, r.probes], [1, []])
    assert.match(r.stderr, /프로세스 목록을 읽지 못했다\(ps 종료 코드 125\)/)
  })

  test("sleep 이 실패하면 쉬지 않은 채 다시 보지 않고 실패한다", async () => {
    const r = await gate({ rooms: [room(4, 8), room(30, 8)], sleep: fail("sleep: broken") })
    assert.deepEqual([r.code, r.probes.length], [1, 1], r.stderr)
  })

  for (const [name, waitSec, took] of [
    ["쉰 시간이 60초까지 늦으면 바쁜 것이라 실제로 쉰 시간을 세어", 90, { sleep: 90_000, docker: 0 }],
    ["여유를 재는 데 걸린 시간은 180초까지 세어", 210, { sleep: 30_000, docker: 180_000 }],
  ] as const) {
    test(`${name} --wait 를 넘기지 않는다`, async (t) => {
      let clock = 0
      t.mock.method(performance, "now", () => clock)
      const r = await gate({ rooms: [room(5, 8)], settings: { waitSec }, onRun: (program) => (clock += program === "sleep" ? took.sleep : program === "docker" ? took.docker : 0) })
      assert.deepEqual([r.code, r.sleeps], [124, 1], r.stderr)
    })
  }

  test("데몬에 연결하지 못하면 여유를 짐작하지 않고 이유를 내며 실패한다", async () => {
    const r = await gate({ rooms: [fail("Cannot connect to the Docker daemon")] })
    assert.equal(r.code, 1)
    assert.match(r.stderr, /여유를 읽지 못했다.*Cannot connect to the Docker daemon/)
  })

  test("Docker 가 응답하지 않고 TERM 도 무시하면 KILL 로 끝내, 하나뿐인 빌드 자리를 계속 쥐지 않는다", async () => {
    const limits: [number | undefined, string | undefined][] = []
    const got = await inProcess(() => dockerGate(JSON.stringify({ minDiskGb: 20, minMemGb: 2, waitSec: 60, globals: [] })), {
      runner: (argv, opts, refuse) => {
        if (argv[0] === "ps") return ok("")
        if (argv[0] !== "docker") return refuse(argv)
        limits.push([opts.timeoutMs, opts.killSignal])
        return { code: 124, stdout: "", stderr: "", timedOut: true }
      },
    })
    assert.notEqual(got.code, 0)
    // run 은 동기라 시간을 넘긴 자식이 TERM 을 무시하면 돌아오지 않는다(lib/proc.ts 머리 주석)
    assert.deepEqual(limits, [[120_000, "SIGKILL"]])
  })

  test("대기열을 거치지 않은 다른 빌드가 돌면 끝날 때까지 기다리고, 그 명령줄은 출력하지 않는다", async () => {
    const r = await gate({ ps: ["  77 /usr/local/bin/docker build --build-arg TOKEN=secret .\n", ""] })
    assert.deepEqual([r.code, r.sleeps], [0, 1], r.stderr)
    assert.match(r.stderr, /다른 이미지 빌드가 돌고 있다\(pid 77\)/)
    assert.doesNotMatch(r.stderr, /secret/)
  })

  test("빌드할 데몬을 고른 docker 전역 옵션으로 여유를 잰다", async () => {
    const r = await gate({ settings: { globals: ["--context", "colima-other"] } })
    assert.deepEqual(r.probes[0].slice(0, 5), ["docker", "--context", "colima-other", "run", "--rm"])
  })

  test("compose up --build 로 띄운 서비스가 계속 돌아도 빌드가 끝났으면 기다리지 않는다", async () => {
    const up = "  70 docker compose up --build\n  71 /x/cli-plugins/docker-compose compose up --build\n"
    const r = await gate({ ps: [`${up}  72 /x/cli-plugins/docker-buildx bake --file - --progress rawjson\n`, up] })
    assert.deepEqual([r.code, r.sleeps], [0, 1], r.stderr)
    assert.match(r.stderr, /다른 이미지 빌드가 돌고 있다\(pid 72\)/)
  })

  test("실제로 이미지를 빌드하는 프로세스만 빌드로 본다", () => {
    for (const line of [
      "docker build .",
      "docker image build -t x .",
      "docker --context c builder build .",
      "/opt/homebrew/bin/docker --context c buildx build -t x .",
      "/x/cli-plugins/docker-buildx buildx build .",
      "docker buildx bake",
      "docker --context c buildx --builder b bake",
      "/x/cli-plugins/docker-buildx bake --file - --progress rawjson",
      "docker --context c compose --project-name p build",
      "/x/docker-compose compose -f a.yml build api",
      "docker compose --compatibility build api",
    ]) {
      assert.equal(isBuild(line), true, line)
    }
    for (const line of [
      "docker run build",
      "docker image ls",
      "docker image rm build",
      "docker builder prune -f --max-used-space 20000000000",
      "docker-buildx buildx prune",
      "docker compose up -d",
      "docker-compose up --build",
      "docker compose logs build",
      "zsh -c docker build .",
      "node docker-slot.ts -- docker build .",
      "docker-buildx docker-cli-plugin-metadata",
      "",
    ]) {
      assert.equal(isBuild(line), false, line)
    }
  })
})

describe("orch slot docker: 이미지 빌드를 머신 전체에서 하나씩 돌린다", () => {
  async function slot(args: string[], env: Record<string, string | undefined> = {}) {
    const slots: { argv: string[]; env: NodeJS.ProcessEnv }[] = []
    const execs: string[][] = []
    const result = await inProcess(
      () =>
        dockerSlot(args, {
          slot: async (argv) => {
            slots.push({ argv, env: { ...process.env } })
            return 7
          },
          exec: (argv) => {
            execs.push(argv)
            return 0
          },
        }),
      { env: { ORCH_MACHINE_DIR: "/machine", ORCH_DOCKER_SLOT_HELD: undefined, HEAVY_SLOT_HELD: undefined, ...env } },
    )
    return { ...result, slots, execs }
  }

  test("모든 저장소가 함께 쓰는 자리 하나짜리 대기열에 세우고 명령의 종료 코드를 그대로 낸다", async () => {
    const r = await slot(["--min-disk", "40", "--min-mem=6", "--", "docker", "--context", "c", "build", "."], { HEAVY_SLOT_HELD: "123" })
    assert.equal(r.code, 7, r.stderr)
    assert.deepEqual(r.slots[0].argv, ["--exclusive", "--slot-dir", "/machine/docker-build-slot", "--slots", "1", "--", "docker", "--context", "c", "build", "."])
    assert.deepEqual(JSON.parse(r.slots[0].env.ORCH_DOCKER_GATE ?? ""), { minDiskGb: 40, minMemGb: 6, waitSec: 1800, globals: ["--context", "c"] })
    assert.equal(r.slots[0].env.MEM_GATE, join(import.meta.dirname, "docker-gate.ts"))
    // 무거운 검사 안에서 불려도 빌드 자리를 건너뛰지 않는다
    assert.equal(r.slots[0].env.HEAVY_SLOT_HELD, undefined)
  })

  test("bake 처럼 라벨을 붙이지 않는 빌드 명령도 지정한 데몬의 여유를 확인한다", async () => {
    const r = await slot(["--", "docker", "--context", "other", "buildx", "bake"])
    assert.deepEqual(JSON.parse(r.slots[0].env.ORCH_DOCKER_GATE ?? "").globals, ["--context", "other"])
  })

  test("모르는 docker 전역 옵션이 있으면 다른 데몬을 확인하지 않고 2 로 끝난다", async () => {
    const r = await slot(["--", "docker", "--weird", "other", "build", "."])
    assert.deepEqual([r.code, r.slots], [2, []])
    assert.match(r.stderr, /모르는 docker 전역 옵션/)
  })

  test("빌드 스크립트의 인자는 docker 전역 옵션으로 읽지 않고 지금 환경의 데몬을 본다", async () => {
    const r = await slot(["--", "./build.sh", "--context", "other"])
    assert.deepEqual(JSON.parse(r.slots[0].env.ORCH_DOCKER_GATE ?? "").globals, [])
  })

  test("빌드를 이 머신에서만 돌리고, 명령에 빌드 자리를 쥐었다고 물려 안에서 다시 부른 빌드가 자기 자리를 기다리지 않게 한다", async () => {
    const r = await slot(["--", "docker", "build", "."], { HEAVY_LOCAL: undefined })
    assert.deepEqual([r.slots[0].env.ORCH_DOCKER_SLOT_HELD, r.slots[0].env.HEAVY_LOCAL], ["1", "1"])
  })

  test("이미 빌드 자리를 쥔 명령 안에서 다시 부르면 자기 자리를 기다리지 않고 바로 실행한다", async () => {
    const r = await slot(["--", "docker", "build", "."], { ORCH_DOCKER_SLOT_HELD: "1" })
    assert.deepEqual([r.execs, r.slots], [[["docker", "build", "."]], []])
  })

  test("명령이 없거나 기준값이 틀리면 대기열에 서지 않고 2 로 끝난다", async () => {
    for (const args of [[], ["--"], ["docker", "build", "."], ["--min-disk", "many", "--", "x"], ["--min-mem"], ["--min-dsk", "40", "--", "x"]]) {
      const r = await slot(args)
      assert.deepEqual([r.code, r.slots], [2, []], args.join(" "))
    }
  })

  test("진입점은 orch slot docker 의 인자를 slot/docker-slot.ts 에 그대로 넘긴다", async () => {
    const r = await throughEntry((start) => orch(["slot", "docker", "--min-mem", "6", "--", "docker", "build", "."], start), tmpdir())
    assert.equal(r.started[0]?.script, "slot/docker-slot.ts")
    assert.deepEqual(r.started[0]?.args, ["--min-mem", "6", "--", "docker", "build", "."])
  })
})
