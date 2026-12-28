// Docker 빌드 캐시를 상한을 넘지 않게 줄이고 VM 디스크의 빈 공간을 맥으로 돌려주는 작업. 느린 틱의 단계(steps/docker-cache.ts)가 틱 밖에 띄운다.
// 설계는 docs/features/orch/resource-reclaim/design.md 의 「빌드 캐시」 다. 이미지, 컨테이너, 볼륨은 지우지 않는다.
//
// 사용: docker-cache-job.ts --repo DIR [--run ID]
//     --repo  띄운 루프의 저장소. 묶음 알림을 이 저장소에 쌓는다
//     --run   알림을 받을 Run. 없으면 로그에만 남긴다
//
// 순서:
//     1. 잠금(~/.cache/orch/docker-cache.lock)을 기다리지 않고 잡는다. 다른 루프의 작업이 쥐었으면 로그 없이 끝난다. 쥔 작업과 그 작업이 띄운 지우는 명령이 모두 죽었으면 회수한다(lib/owner-lock.ts).
//        잡은 뒤 상한과 끝낸 시각을 다시 본다
//     2. 이미지 빌드가 돌면(lib/machine/docker-build.ts) DOCKER-CACHE-SKIP 을 남기고 끝낸 시각을 적지 않는다. 다음 느린 틱이 다시 본다
//     3. 이 컴퓨터에 설치된 것으로 확인한 런타임 가운데 이미 켜진 것만 고른다(targets, container_runtimes.ts 의 ownSocket). 런타임을 켜거나 context 를 바꾸지 않고, 이 맥 밖의 엔진에는 연결하지 않는다.
//        누구의 것인지 모르는 unix 소켓은 뒤에 원격 엔진이 있을 수 있어 묻지도 지우지도 않고 DOCKER-CACHE-SKIP 만 남긴다. 이 줄은 끝낸 시각을 적을 때만 남겨 하루 한 번이다.
//        이런 소켓만 있고 확인한 런타임이 모두 꺼진 날도 끝낸 것으로 적는다. 그날 나중에 켠 런타임은 다음 날 본다
//        그런 소켓 없이 모두 꺼져 있으면 로그도 시각도 남기지 않는다. 나중에 켜면 그날 본다. docker 를 부르지 못했거나 응답이 없어 꺼졌는지 모르는 것은 실패로 센다(recheck)
//     4. 런타임마다 크기를 보고 상한을 넘으면 줄인다(cutCache). 그 뒤 빈 공간을 돌려준다(returnSpace). 하나가 실패해도 다음 런타임을 이어서 한다
//     5. 끝낸 시각을 적는다. 실패가 있으면 빌드 때문에 미룬 런타임이 있어도 적어 다음 날 다시 한다. 틱마다 다시 하면 몇십 분짜리 실패가 하루 종일 이어진다
//
// 줄이기:
//     크기는 `docker system df` 의 Build Cache 줄 RECLAIMABLE 이다. 이미지와 나눠 쓰는 캐시가 빠져 BuildKit 이 상한과 비교하는 값과 같다. 읽지 못하면 지우지 않는다.
//     대상은 context 나 빌더의 이름으로 고르지 않고, 이 컴퓨터의 런타임 것으로 확인한 unix 소켓의 실제 주소로 고정한다(engineEnv). 크기를 재는 명령, 도움말, 지우는 명령, 다시 재는 명령이 모두 같은 환경으로 돈다.
//     이름으로 고르면 buildx 가 자기 저장소를 먼저 찾아, context 와 이름이 같은 원격 빌더의 캐시를 지운다(buildx 0.39.1 실측).
//     상한 옵션은 `docker builder prune --help` 에 있는 것 가운데 고른다(LIMIT_OPTIONS). 하나도 없으면 지우지 않는다.
//     지우는 명령은 pruneArgs 만 만들고 늘 상한을 넣는다. 상한은 바이트의 십진수로 준다. Docker 는 `20GB` 를 20GiB 로 읽고,
//     `1e21` 처럼 넘치는 값은 상한 없음으로 읽어 모두 지운다(Docker 29.10 실측). 그래서 안전한 정수가 아니면 던진다.
//     `-a` 는 주지 않는다. 주면 이미지와 나눠 쓰는 캐시까지 지우면서 그 크기를 줄인 것으로 세어, 상한까지 줄기 전에 멈춘다(BuildKit cache/manager.go, 실측).
//     상한은 넘지 않게 하는 크기다. 엔진은 항목을 통째로 지우므로 마지막에 지운 항목만큼 상한보다 더 줄 수 있다. 큰 항목 하나만 있으면 0 이 될 수도 있다.
//
// 빌드와 겹치지 않기: 지우는 동안 orch 의 Docker 빌드 자리(slot/docker-slot.ts)를 쥔다. 기다리지 않고, 못 잡으면 빌드 중으로 본다.
//     지우는 명령은 먼저 WAITER 로 띄워 세워 둔다. 그 프로세스 그룹을 잠금과 빌드 자리에 주인으로 적고(lib/holder.ts), 빌드가 도는지 마지막으로 본 뒤 바로 시작하게 한다. 그 사이에 다른 조회는 없다.
//     이 작업만 죽고 명령이 남아도 그룹이 모두 끝날 때까지 다음 작업과 기다리던 빌드가 시작하지 않는다.
//
// 회수: 회수 명령이 있는 런타임(reclaim 이 fstrim 인 Colima)만 한다. 이번에 줄였거나, VM 디스크 파일과 VM 사용량의 차이가 colima_trim.ts 의 기준보다 크면
//     그 파일의 trimUntilDone 을 부른다. fstrim 은 데이터를 지우지 않는다.
//
// 시간 상한: 런타임마다 줄이기 30분(PRUNE_MS), 회수는 5분(TRIM_MAX_SEC) 뒤 새 시도를 하지 않고 fstrim 한 번은 5분까지다. 명령마다 시간 제한이 있어 멈춘 Docker 가 잠금을 계속 쥐게 두지 않는다.
//     이 작업이 먼저 죽으면 WAITER 의 지킴이가 경과 시간으로 같은 제한에 여유(ORPHAN_SLACK_SEC)를 더한 때에 명령을 끝낸다.
//     줄이기를 도중에 끊어도 상한을 밑돈 뒤 더 지우지 않는다. BuildKit 이 항목을 하나씩 지우며 그때마다 상한과 비교한다.
//
// 출력(띄운 쪽이 loop.log 로 잇는다):
//     DOCKER-CACHE <한 일>        줄였거나 회수했을 때. 같은 글을 묶음 알림(DIGEST)에 넣는다
//     DOCKER-CACHE-SKIP <이유>    이미지 빌드가 돌아 미뤘거나, 누구의 것인지 모르는 소켓이라 줄이지 않는다
//     DOCKER-CACHE-FAIL <이유>    실패. 사흘 이어지면 DOCKER-CACHE-STUCK 을 한 번 묶음 알림에 넣는다
// 종료 코드: 0. 실패도 로그와 상태로만 남긴다. 2 는 인자 오류다

import { parseArgs } from "node:util"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { writeFileAtomic } from "../../../../modules/kit/atomic-write.ts"
import { DEFAULTS, gapBytes, measure, trim, trimUntilDone, type Measure } from "../../../machine-cleanup/scripts/colima_trim.ts"
import { detectRuntimes, isLocalEndpoint, ownSocket, type Runtime } from "../../../machine-cleanup/scripts/container_runtimes.ts"
import { isObject } from "../core/json.ts"
import { formatSize, parseSize } from "../lib/cleanup/docker.ts"
import { sendNotice } from "../lib/coordinator/run-notice.ts"
import { otherBuild } from "../lib/machine/docker-build.ts"
import { dockerCacheGb } from "../lib/machine/machine-config.ts"
import { machineDir } from "../lib/machine/machine.ts"
import { OwnerLockBusy, withOwnerLock } from "../lib/owner-lock.ts"
import { groupGone, holderOf, type GroupWait, type Holder } from "../lib/holder.ts"
import { killGroup, run, runAsync, type RunOptions, type RunResult } from "../lib/proc.ts"
import { Queue } from "../slot/heavy-slot.ts"
import { dockerCacheFile, doneToday, readDockerCache, withinDay } from "./steps/docker-cache.ts"
import type { DockerCacheRun } from "./steps/docker-cache.schema.ts"
import { log, oneLine } from "./steps/shared.ts"

const GB = 1e9
// machine-cleanup 의 docker_cleanup.ts 와 같다. 38.7GB 를 지우는 데 5분을 넘긴 실측(2026-11-20)이 있다
const PRUNE_MS = 30 * 60_000
const ORPHAN_SLACK_SEC = 60
const GROUP_POLL_MS = 500
const GROUP_KILL_MS = 10_000
// `system df` 는 이미지와 볼륨의 크기도 함께 재서 느릴 수 있다
const DF_MS = 3 * 60_000
const HELP_MS = 30_000
// container_runtimes.ts 가 켜졌는지 물을 때의 시간 제한과 같다
const INFO_MS = 15_000
const MEASURE_SEC = 60
const TRIM_SEC = 5 * 60
const TRIM_MAX_SEC = 5 * 60
const TOLD_DAYS = 3

// 상한 옵션. 앞의 것부터 쓴다
//   --max-used-space   buildx 0.18 부터. 뜻이 상한 그대로다. BuildKit 이 0.17 보다 낮으면 buildx 가 지우기 전에 거절하므로(NEEDS_NEWER) 다음 것을 쓴다
//   --reserved-space   buildx 0.18 부터. 혼자 주면 이 값까지 줄인다. 옛 엔진에는 --keep-storage 와 같은 칸으로 간다
//   --keep-storage     buildx 0.17 까지와, buildx 없이 도는 docker 의 builder prune
export const LIMIT_OPTIONS = ["--max-used-space", "--reserved-space", "--keep-storage"] as const

export type LimitOption = (typeof LIMIT_OPTIONS)[number]

// 엔진이 꺼져 있을 때 `docker info` 가 내는 글. 소켓이 없거나, 소켓만 남았거나, 아직 없는 context 다(Docker 29.10 실측)
const ENGINE_OFF = /Cannot connect to the Docker daemon|no such file or directory|connection refused|context not found/i

const NEEDS_NEWER = /is required for max-used-space/

// 지우는 명령을 세워 두는 perl. stdin 으로 go 를 받으면 자기 자신을 명령으로 바꾼다(exec). 그래서 미리 적어 둔 pid 가 그대로 명령의 pid 다.
// go 를 받기 전에 띄운 쪽이 죽으면 stdin 이 닫혀 명령을 시작하지 않고 끝난다. 자식 하나를 지킴이로 남겨, 띄운 쪽이 없어도 시간이 지나면 명령의 그룹에 KILL 을 보낸다.
// 지킴이는 명령의 그룹이 빌 때까지 남는다. docker 가 래퍼면 래퍼가 먼저 죽고 진짜 docker 만 남을 수 있다. 자기는 다른 그룹으로 나와 그 그룹에 세지 않는다.
// 시각을 보지 않고 쉰 시간을 더해 시계가 바뀌어도 제한이 같다. 출력 파이프는 닫아 둬 명령의 끝을 늦추지 않는다
export const WAITER = [
  "my $limit = shift @ARGV;",
  'my $go = <STDIN>; exit 125 unless defined $go && $go eq "go\n";',
  'open(STDIN, "<", "/dev/null");',
  'my $main = $$; my $guard = fork(); die "docker-cache: fork: $!\n" unless defined $guard;',
  "if ($guard == 0) {",
  "  setpgrp(0, 0); close(STDOUT); close(STDERR);",
  '  while (kill(0, -$main)) { if ($limit <= 0) { kill("KILL", -$main); exit 0; } select(undef, undef, undef, 0.5); $limit -= 0.5; }',
  "  exit 0;",
  "}",
  'exec { $ARGV[0] } @ARGV; print STDERR "$ARGV[0]: $!\n"; exit 127;',
].join(" ")

// 켜진 로컬 런타임. socket 은 이 컴퓨터에 설치된 그 런타임의 것으로 확인한 주소다. 뒤의 명령은 모두 이 주소로 간다
export type Target = Runtime & { socket: string }

// docker 가 socket 의 엔진만 보게 하는 환경. BUILDX_BUILDER 와 buildx 저장소에서 고른 빌더는 DOCKER_HOST 보다 앞선다.
// DOCKER_CONTEXT 는 DOCKER_HOST 가 있으면 쓰이지 않지만(Docker 29.10 의 resolveContextName), 대상을 하나로 두려고 함께 지운다.
// 저장소를 빈 폴더(buildxDir)로 두면 buildx 가 DOCKER_HOST 의 엔진에 든 빌더만 쓴다. TLS 변수는 원격 엔진용이라 unix 소켓에서는 뺀다
export function engineEnv(socket: string, buildxDir: string): NonNullable<RunOptions["env"]> {
  if (!isLocalEndpoint(socket)) throw new Error(`이 컴퓨터의 소켓이 아니어서 명령을 보내지 않는다: ${socket}`)
  return { DOCKER_HOST: socket, BUILDX_CONFIG: buildxDir, BUILDX_BUILDER: undefined, DOCKER_CONTEXT: undefined, DOCKER_TLS: undefined, DOCKER_TLS_VERIFY: undefined, DOCKER_CERT_PATH: undefined }
}

export type JobIo = {
  limitGb: () => number | false
  // 기다리지 않는 잠금. 다른 작업이 쥐었으면 OwnerLockBusy 를 던진다
  // shareWith 는 띄운 명령의 그룹을 이 잠금의 주인으로 함께 적는다
  lock: (work: (shareWith: ShareWith) => Promise<void>) => Promise<void>
  readRun: () => DockerCacheRun | null
  writeRun: (run: DockerCacheRun) => void
  nowMs: () => number
  building: () => boolean
  runtimes: () => Runtime[]
  // context 목록. 엔진에는 연결하지 않는다
  contexts: () => RunResult
  // socket 의 엔진에 묻는 명령
  docker: (socket: string, args: string[], timeoutMs: number) => RunResult
  // 지우는 명령을 세워 두고 pid 로 ready 를 부른 뒤 시작한다. ready 가 던지면 시작하지 않는다
  prune: (socket: string, args: string[], ready: (pid: number) => Promise<void>) => Promise<RunResult>
  // orch 의 Docker 빌드 자리를 쥐고 부른다. 자리가 없으면 부르지 않고 null 이다. shareWith 는 lock 의 것과 같다
  withBuildSlot: <T>(work: (shareWith: ShareWith) => Promise<T>) => Promise<T | null>
  measure: (profile: string, disk: string) => Measure
  trim: (profile: string) => number
  sleep?: (seconds: number) => void
  // 묶음 알림에 넣었으면 true
  notify: (kind: string, text: string) => boolean
  log: (line: string) => void
}

// 이미지 빌드가 돌아 이번에는 그만둔다
class Busy extends Error {}

function firstLine(done: RunResult): string {
  if (done.timedOut) return "시간 안에 끝나지 않았다"
  const lines = (done.stderr.trim() || done.stdout.trim()).split("\n")
  return lines.find((line) => /^error/i.test(line.trim()))?.trim() || lines[0] || `종료 코드 ${done.code}`
}

// 이 컴퓨터에 설치된 것으로 확인했고 이미 켜져 있는 런타임
export function targets(runtimes: Runtime[]): Target[] {
  return runtimes.flatMap((rt) => {
    const socket = rt.state === "running" ? ownSocket(rt) : null
    return socket === null ? [] : [{ ...rt, socket }]
  })
}

// 소켓은 있는데 누구의 것인지 확인하지 못한 런타임. 뒤에 원격 엔진이 있을 수 있어 연결하지 않는다
function unowned(runtimes: Runtime[]): Runtime[] {
  return runtimes.filter((rt) => rt.local && rt.endpoint?.startsWith("unix://") && ownSocket(rt) === null && existsSync(rt.endpoint.slice("unix://".length)))
}

// 켜진 것으로 보이지 않는 로컬 런타임에 다시 묻는다. detectRuntimes 는 시간 초과나 권한 오류도 꺼진 것으로 내는데,
// 그대로 넘기면 줄이지 못하는 날이 이어져도 아무 기록이 없다. 응답하면 켜진 것으로 고쳐 내고, 꺼졌는지 확인하지 못했으면 이유를 failures 에 넣는다
function recheck(rt: Runtime, failures: string[], io: JobIo): Runtime {
  const socket = rt.state === "running" ? null : ownSocket(rt)
  if (socket === null) return rt
  const done = io.docker(socket, ["info"], INFO_MS)
  if (done.code === 0 && !done.timedOut) return { ...rt, state: "running" }
  if (done.timedOut || !ENGINE_OFF.test(done.stderr)) failures.push(`${rt.label}: 켜져 있는지 확인하지 못했다: ${firstLine(done)}`)
  return rt
}

// `docker system df --format '{{json .}}'` 의 Build Cache 줄 RECLAIMABLE(바이트). 읽지 못하면 null
export function reclaimableBytes(stdout: string): number | null {
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue
    try {
      const row: unknown = JSON.parse(line)
      if (isObject(row) && row.Type === "Build Cache") return parseSize(typeof row.Reclaimable === "string" ? row.Reclaimable.replace(/\s*\(.*\)$/, "") : null)
    } catch {
      return null
    }
  }
  return null
}

// 이 클라이언트가 받는 상한 옵션. `docker builder prune --help` 의 옵션 줄에서 찾는다
export function pruneOptions(help: string): LimitOption[] {
  const names = new Set([...help.matchAll(/^\s+(?:-\w, )?(--[\w-]+)/gm)].map((m) => m[1]))
  return LIMIT_OPTIONS.filter((name) => names.has(name))
}

// 지우는 명령. 이 파일에서 prune 을 만드는 자리는 여기뿐이고 상한이 없으면 만들지 않는다(머리 주석의 「줄이기」)
export function pruneArgs(option: LimitOption, limitBytes: number): string[] {
  if (!Number.isSafeInteger(limitBytes) || limitBytes < GB) throw new Error(`빌드 캐시 상한이 틀려 지우지 않는다: ${limitBytes}`)
  return ["builder", "prune", "-f", option, String(limitBytes)]
}

function cacheSize(socket: string, io: JobIo): number | null {
  const done = io.docker(socket, ["system", "df", "--format", "{{json .}}"], DF_MS)
  return done.code === 0 ? reclaimableBytes(done.stdout) : null
}

// 띄운 명령의 그룹 번호와, 그 명령줄에 있는 글
type ShareWith = (pid: number, command: string) => void | Promise<void>

// 상한을 넘지 않게 줄이는 명령을 보낸다. 빌드가 돌면 Busy, 지우지 못했으면 이유를 던진다
async function prune(socket: string, limitBytes: number, options: LimitOption[], lock: ShareWith, slot: ShareWith, io: JobIo): Promise<void> {
  for (const [at, option] of options.entries()) {
    let stopped: unknown
    const args = pruneArgs(option, limitBytes)
    const done = await io.prune(socket, args, async (pid) => {
      try {
        await lock(pid, groupMark(args))
        await slot(pid, groupMark(args))
        // 여기서 돌아가면 바로 명령이 시작한다. 이 확인 뒤에 다른 조회를 두지 않는다
        if (io.building()) throw new Busy("이미지 빌드가 돌고 있다")
      } catch (error) {
        stopped = error
        throw error
      }
    })
    if (stopped !== undefined) throw stopped
    if (done.code === 0) return
    if (at + 1 < options.length && NEEDS_NEWER.test(done.stderr)) continue
    throw new Error(`builder prune 이 실패했다: ${firstLine(done)}`)
  }
}

// detectRuntimes 는 context 목록을 읽지 못하면 런타임이 없는 것처럼 낸다. 먼저 읽어 보고 실패면 이유를 던진다
function findRuntimes(io: JobIo): Runtime[] {
  const done = io.contexts()
  if (done.code !== 0) throw new Error(`docker context 목록을 읽지 못했다: ${firstLine(done)}`)
  return io.runtimes()
}

// left 는 줄인 뒤 남은 캐시의 크기다. 줄이지 않았으면 0 이다
type Outcome = { cut: number; left: number; returned: number; failures: string[]; busy: boolean }

// 크기를 보고 상한을 넘으면 줄인다. 줄인 양과 실패를 out 에 적고, 지우는 명령을 보냈으면 true 다
async function cutCache(rt: Target, limitBytes: number, out: Outcome, lock: ShareWith, io: JobIo): Promise<boolean> {
  const before = cacheSize(rt.socket, io)
  if (before === null) throw new Error("빌드 캐시의 크기를 읽지 못해 지우지 않는다")
  if (before <= limitBytes) return false
  const help = io.docker(rt.socket, ["builder", "prune", "--help"], HELP_MS)
  const options = pruneOptions(help.code === 0 ? help.stdout : "")
  if (options.length === 0) throw new Error("이 docker 의 builder prune 에서 상한 옵션을 찾지 못해 지우지 않는다")
  // 자리를 쥔 동안의 예외는 값으로 받아 자리를 놓은 뒤 던진다. 시간을 넘겨 끊긴 뒤에도 그때까지 줄인 양을 센다
  const failure = await io.withBuildSlot(async (slot) => {
    try {
      await prune(rt.socket, limitBytes, options, lock, slot, io)
      return { error: undefined }
    } catch (error) {
      return { error }
    }
  })
  if (failure === null || failure.error instanceof Busy) throw new Busy()
  const after = cacheSize(rt.socket, io)
  if (after !== null) {
    out.cut = Math.max(0, before - after)
    out.left = after
  }
  if (failure.error !== undefined) out.failures.push(oneLine(failure.error))
  else if (after === null) out.failures.push("줄인 뒤 빌드 캐시의 크기를 읽지 못했다")
  else if (after > limitBytes) io.log(`DOCKER-CACHE-LEFT ${rt.label}: 빌드 캐시 ${formatSize(after)} 가 남았다(상한 ${formatSize(limitBytes)}). 쓰는 중이거나 BuildKit 이 남기는 캐시다`)
  return true
}

// VM 디스크의 빈 공간을 맥으로 돌려주고 디스크 파일이 줄어든 바이트를 낸다. pruned 가 아니면 차이가 기준보다 클 때만 한다
function returnSpace(rt: Runtime, pruned: boolean, io: JobIo): number {
  if (rt.reclaim !== "fstrim" || rt.profile === null) return 0
  const { profile, disk_path: disk } = rt
  if (disk === null) throw new Error("VM 디스크 파일을 찾지 못해 회수하지 못했다")
  const before = io.measure(profile, disk)
  if (!pruned && gapBytes(before[0], before[1]) <= DEFAULTS.thresholdBytes) return 0
  const [, after] = trimUntilDone(
    () => io.trim(profile),
    () => io.measure(profile, disk),
    DEFAULTS.thresholdBytes,
    DEFAULTS.maxAttempts,
    DEFAULTS.intervalSec,
    TRIM_MAX_SEC,
    { clock: () => io.nowMs() / 1000, sleep: io.sleep, out: () => {} },
  )
  return Math.max(0, before[0] - after[0])
}

async function shrinkRuntime(rt: Target, limitBytes: number, lock: ShareWith, io: JobIo): Promise<Outcome> {
  const out: Outcome = { cut: 0, left: 0, returned: 0, failures: [], busy: false }
  let pruned = false
  try {
    pruned = await cutCache(rt, limitBytes, out, lock, io)
  } catch (error) {
    if (error instanceof Busy) return { ...out, busy: true }
    out.failures.push(oneLine(error))
  }
  // 줄이지 못했어도 예전에 지운 공간이 남아 있을 수 있어 회수는 한다
  try {
    out.returned = returnSpace(rt, pruned, io)
  } catch (error) {
    out.failures.push(oneLine(error))
  }
  return out
}

// 한 일의 글. 한 일이 없으면 null
export function doneText(label: string, { cut, left, returned }: Pick<Outcome, "cut" | "left" | "returned">, limitBytes: number): string | null {
  const parts = [
    ...(cut > 0 ? [`빌드 캐시 ${formatSize(cut)} 를 지워 ${formatSize(left)} 가 남았다(상한 ${formatSize(limitBytes)}. 항목을 통째로 지워 상한보다 더 줄 수 있다)`] : []),
    ...(returned > 0 ? [`VM 디스크 파일을 ${formatSize(returned)} 줄여 맥으로 돌려줬다`] : []),
  ]
  return parts.length ? `${label}: ${parts.join(". ")}` : null
}

// 끝낸 작업의 기록. 같은 날 다시 한 실패는 날수에 더하지 않는다
export function nextRun(last: DockerCacheRun | null, limitGb: number, nowMs: number, failed: boolean): DockerCacheRun {
  const days = last?.failed_days ?? 0
  const failedDays = !failed ? 0 : days > 0 && withinDay(last, nowMs) ? days : days + 1
  return { finished_at: nowMs, limit_gb: limitGb, failed_days: failedDays, failure_told: failed && (last?.failure_told ?? false) }
}

// 끝낸 시각을 적고, 실패가 사흘 이어졌으면 한 번 알린다. 적은 뒤에 알려, 적지 못하는 날 틱마다 알리지 않게 한다
function finish(limitGb: number, failures: string[], io: JobIo): void {
  const next = nextRun(io.readRun(), limitGb, io.nowMs(), failures.length > 0)
  const tell = next.failed_days >= TOLD_DAYS && !next.failure_told
  io.writeRun(tell ? { ...next, failure_told: true } : next)
  if (tell && !io.notify("DOCKER-CACHE-STUCK", `Docker 빌드 캐시 줄이기가 ${next.failed_days}일째 실패한다. ${failures.join("; ")}`)) io.writeRun(next)
}

async function work(lock: ShareWith, io: JobIo): Promise<void> {
  const limitGb = io.limitGb()
  // 다른 루프가 먼저 끝냈거나 그사이 설정을 껐을 수 있다
  if (limitGb === false || doneToday(io.readRun(), limitGb, io.nowMs())) return
  const limitBytes = Math.floor(limitGb * GB)
  const texts: string[] = []
  const failures: string[] = []
  let skipped: Runtime[] = []
  let busy = false
  try {
    busy = io.building()
    const runtimes = busy ? [] : findRuntimes(io).map((rt) => recheck(rt, failures, io))
    const found = targets(runtimes)
    skipped = unowned(runtimes)
    if (!busy && found.length === 0 && failures.length === 0 && skipped.length === 0) return
    for (const rt of found) {
      const out = await shrinkRuntime(rt, limitBytes, lock, io)
      busy ||= out.busy
      failures.push(...out.failures.map((reason) => `${rt.label}: ${reason}`))
      const text = doneText(rt.label, out, limitBytes)
      if (text) texts.push(text)
    }
  } catch (error) {
    failures.push(oneLine(error))
  }
  for (const reason of failures) io.log(`DOCKER-CACHE-FAIL ${reason}`)
  if (texts.length) {
    io.log(`DOCKER-CACHE ${texts.join(", ")}`)
    io.notify("DOCKER-CACHE", texts.join(", "))
  }
  // 실패가 있으면 미룬 런타임이 있어도 그날은 끝낸다. 적지 않으면 몇십 분짜리 실패를 틱마다 되풀이한다
  const again = busy && failures.length === 0
  if (busy) io.log(`DOCKER-CACHE-SKIP 이미지 빌드가 돌고 있다. ${again ? "다음 느린 틱이" : "다른 실패가 있어 다음 날"} 다시 본다`)
  if (again) return
  for (const rt of skipped) io.log(`DOCKER-CACHE-SKIP ${rt.label}(context ${rt.context ?? "없음"}): 이 컴퓨터의 런타임인지 확인하지 못한 소켓이라 줄이지 않는다`)
  finish(limitGb, failures, io)
}

export async function runDockerCacheJob(io: JobIo): Promise<void> {
  try {
    await io.lock((shareWith) => work(shareWith, io))
  } catch (error) {
    if (error instanceof OwnerLockBusy) return
    io.log(`DOCKER-CACHE-FAIL ${oneLine(error)}`)
  }
}

// 그룹에 남은 프로세스가 이 명령인지 가릴 글. docker 가 buildx 플러그인을 띄우면 앞의 이름은 바뀌고 prune 부터는 그대로다
const groupMark = (args: string[]): string => args.slice(1).join(" ")

// 명령이 끝난 뒤 남은 그룹을 기다리는 값. spentMs 는 명령을 띄운 뒤 지난 시간이다. 이미 시간을 넘겨 끊은 명령의 그룹은 바로 끝낸다
export function groupWait(timedOut: boolean, spentMs: number): GroupWait {
  return { limitMs: timedOut ? 0 : PRUNE_MS - spentMs, graceMs: GROUP_KILL_MS, pollMs: GROUP_POLL_MS, kill: (pid) => killGroup(pid, "SIGKILL") }
}

// 지우는 명령을 띄우고 그룹이 모두 끝난 뒤에 돌아온다. 래퍼가 먼저 죽으면 runAsync 는 진짜 docker 가 남아 있어도 끝난다. 줄이기의 시간 제한까지 기다리고, 넘기면 그룹에 KILL 을 보낸다.
// 그래도 남으면 잠금과 빌드 자리는 그 그룹이 끝날 때까지 놓이지 않는다
async function runPrune(env: NonNullable<RunOptions["env"]>, args: string[], ready: (pid: number) => Promise<void>): Promise<RunResult> {
  const began = performance.now()
  let holder: Holder | undefined
  const done = await runAsync(["perl", "-e", WAITER, String(PRUNE_MS / 1000 + ORPHAN_SLACK_SEC), "docker", ...args], {
    env,
    timeoutMs: PRUNE_MS,
    group: true,
    input: "go\n",
    onStart: async (pid) => {
      holder = holderOf(pid, groupMark(args))
      await ready(pid)
    },
  })
  if (holder) await groupGone(holder, groupWait(done.timedOut, performance.now() - began))
  return done
}

// 큰 이미지 빌드(slot/docker-slot.ts)와 같은 자리를 기다리지 않고 잡는다. 이 프로세스와 함께 적은 명령이 모두 죽으면 등록은 다음 빌드가 지운다
async function withBuildSlot<T>(action: (shareWith: ShareWith) => Promise<T>): Promise<T | null> {
  const queue = new Queue(join(machineDir(), "docker-build-slot"), 1, { command: "docker builder prune (docker-cache-job)", exact: true })
  try {
    await queue.register(true)
    return (await queue.claim()) ? await action((pid, command) => queue.shareWith(pid, command)) : null
  } finally {
    await queue.cleanup()
  }
}

export async function main(argv: string[]): Promise<number> {
  let repo: string | undefined
  let runId: string | undefined
  try {
    ;({ repo, run: runId } = parseArgs({ args: argv, options: { repo: { type: "string" }, run: { type: "string" } } }).values)
    if (!repo) throw new Error("--repo 가 필요하다")
  } catch (error) {
    process.stderr.write(`docker-cache-job: ${oneLine(error)}\n`)
    return 2
  }
  const target = repo
  const primary = runId ?? null
  // 빈 buildx 저장소(engineEnv). 처음 쓸 때 만들고 끝나면 지운다. 끈 설정에서는 만들지 않는다
  let made: string | undefined
  const buildxDir = () => (made ??= mkdtempSync(join(tmpdir(), "orch-docker-cache-")))
  const io: JobIo = {
    limitGb: dockerCacheGb,
    lock: (action) => withOwnerLock(join(machineDir(), "docker-cache.lock"), action, { waitMs: 0, exact: true }),
    readRun: () => readDockerCache(),
    writeRun: (state) => writeFileAtomic(dockerCacheFile(), JSON.stringify(state)),
    nowMs: () => Date.now(),
    building: () => otherBuild() !== null,
    runtimes: () => detectRuntimes({ localOnly: true }),
    contexts: () => run(["docker", "context", "ls", "--format", "{{json .}}"], { timeoutMs: HELP_MS, killSignal: "SIGKILL" }),
    docker: (socket, args, timeoutMs) => run(["docker", ...args], { env: engineEnv(socket, buildxDir()), timeoutMs, killSignal: "SIGKILL" }),
    prune: (socket, args, ready) => runPrune(engineEnv(socket, buildxDir()), args, ready),
    withBuildSlot,
    measure: (profile, disk) => measure(profile, disk, MEASURE_SEC),
    trim: (profile) => trim(profile, TRIM_SEC),
    notify: (kind, text) => {
      if (!primary) return false
      try {
        sendNotice(kind, null, text, primary, target)
        return true
      } catch (error) {
        log(`DOCKER-CACHE-FAIL 알림을 쌓지 못했다: ${oneLine(error)}`)
        return false
      }
    },
    log,
  }
  try {
    await runDockerCacheJob(io)
  } finally {
    if (made !== undefined) rmSync(made, { recursive: true, force: true })
  }
  return 0
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code
    },
    (error: unknown) => {
      log(`DOCKER-CACHE-FAIL ${(error as Error)?.stack ?? String(error)}`)
      process.exitCode = 1
    },
  )
}
