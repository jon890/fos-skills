// Docker 빌드 캐시를 상한까지 줄이고 VM 디스크의 빈 공간을 맥으로 돌려주는 작업. 느린 틱의 단계(steps/docker-cache.ts)가 틱 밖에 띄운다.
// 설계는 docs/features/orch/resource-reclaim/design.md 의 「빌드 캐시」 다. 이미지, 컨테이너, 볼륨은 지우지 않는다.
//
// 사용: docker-cache-job.ts --repo DIR [--run ID]
//     --repo  띄운 루프의 저장소. 묶음 알림을 이 저장소에 쌓는다
//     --run   알림을 받을 Run. 없으면 로그에만 남긴다
//
// 순서:
//     1. 잠금(~/.cache/orch/docker-cache.lock)을 기다리지 않고 잡는다. 다른 루프의 작업이 쥐었으면 로그 없이 끝난다. 쥔 프로세스가 죽었으면 회수한다(lib/owner-lock.ts).
//        잡은 뒤 상한과 끝낸 시각을 다시 본다
//     2. 이미지 빌드가 돌면(lib/machine/docker-build.ts) DOCKER-CACHE-SKIP 을 남기고 끝낸 시각을 적지 않는다. 다음 느린 틱이 다시 본다
//     3. 이 컴퓨터 안에서 이미 켜진 런타임만 고른다(targets). 런타임을 켜거나 context 를 바꾸지 않고, 이 맥 밖의 엔진에는 연결하지 않는다.
//        모두 꺼져 있으면 로그도 시각도 남기지 않는다. 나중에 켜면 그날 본다. docker 를 부르지 못했거나 응답이 없어 꺼졌는지 모르는 것은 실패로 센다(recheck)
//     4. 런타임마다 크기를 보고 상한을 넘으면 줄인다(cutCache). 그 뒤 빈 공간을 돌려준다(returnSpace). 하나가 실패해도 다음 런타임을 이어서 한다
//     5. 끝낸 시각을 적는다. 실패가 있으면 빌드 때문에 미룬 런타임이 있어도 적어 다음 날 다시 한다. 틱마다 다시 하면 몇십 분짜리 실패가 하루 종일 이어진다
//
// 줄이기:
//     크기는 `docker system df` 의 Build Cache 줄 RECLAIMABLE 이다. 이미지와 나눠 쓰는 캐시가 빠져 BuildKit 이 상한과 비교하는 값과 같다. 읽지 못하면 지우지 않는다.
//     상한 옵션은 그 context 의 `docker builder prune --help` 에 있는 것 가운데 고른다(LIMIT_OPTIONS). 하나도 없으면 지우지 않는다.
//     지우는 명령은 pruneArgs 만 만들고 늘 상한을 넣는다. 상한은 바이트의 십진수로 준다. Docker 는 `20GB` 를 20GiB 로 읽고,
//     `1e21` 처럼 넘치는 값은 상한 없음으로 읽어 모두 지운다(Docker 29.10 실측). 그래서 안전한 정수가 아니면 던진다.
//     `-a` 는 주지 않는다. 주면 이미지와 나눠 쓰는 캐시까지 지우면서 그 크기를 줄인 것으로 세어, 상한까지 줄기 전에 멈춘다(BuildKit cache/manager.go, 실측).
//     `--builder <context>` 를 함께 준다. 없으면 BUILDX_BUILDER 나 `docker buildx use` 로 고른 다른 빌더의 캐시를 지울 수 있다.
//     지우는 동안 orch 의 Docker 빌드 자리(slot/docker-slot.ts)를 쥔다. 기다리지 않고, 못 잡으면 빌드 중으로 본다.
//     지우기 직전에 빌드가 도는지와 context 의 엔드포인트가 이 컴퓨터의 소켓인지 다시 본다.
//
// 회수: 회수 명령이 있는 런타임(reclaim 이 fstrim 인 Colima)만 한다. 이번에 줄였거나, VM 디스크 파일과 VM 사용량의 차이가 colima_trim.ts 의 기준보다 크면
//     그 파일의 trimUntilDone 을 부른다. fstrim 은 데이터를 지우지 않는다.
//
// 시간 상한: 런타임마다 줄이기 30분(PRUNE_MS), 회수는 5분(TRIM_MAX_SEC) 뒤 새 시도를 하지 않고 fstrim 한 번은 5분까지다. 명령마다 시간 제한이 있어 멈춘 Docker 가 잠금을 계속 쥐게 두지 않는다.
//     줄이기를 도중에 끊어도 상한 아래로 지우지 않는다. BuildKit 이 레코드를 하나씩 지우며 상한과 비교한다.
//
// 출력(띄운 쪽이 loop.log 로 잇는다):
//     DOCKER-CACHE <한 일>        줄였거나 회수했을 때. 같은 글을 묶음 알림(DIGEST)에 넣는다
//     DOCKER-CACHE-SKIP <이유>    이미지 빌드가 돌아 미뤘다
//     DOCKER-CACHE-FAIL <이유>    실패. 사흘 이어지면 DOCKER-CACHE-STUCK 을 한 번 묶음 알림에 넣는다
// 종료 코드: 0. 실패도 로그와 상태로만 남긴다. 2 는 인자 오류다

import { parseArgs } from "node:util"
import { join } from "node:path"
import { writeFileAtomic } from "../../../../modules/kit/atomic-write.ts"
import { DEFAULTS, gapBytes, measure, trim, trimUntilDone, type Measure } from "../../../machine-cleanup/scripts/colima_trim.ts"
import { contextEndpoint, detectRuntimes, isLocalEndpoint, type Runtime } from "../../../machine-cleanup/scripts/container_runtimes.ts"
import { isObject } from "../core/json.ts"
import { formatSize, parseSize } from "../lib/cleanup/docker.ts"
import { sendNotice } from "../lib/coordinator/run-notice.ts"
import { otherBuild } from "../lib/machine/docker-build.ts"
import { dockerCacheGb } from "../lib/machine/machine-config.ts"
import { machineDir } from "../lib/machine/machine.ts"
import { OwnerLockBusy, withOwnerLock } from "../lib/owner-lock.ts"
import { run, type RunResult } from "../lib/proc.ts"
import { Queue } from "../slot/heavy-slot.ts"
import { dockerCacheFile, doneToday, readDockerCache, withinDay } from "./steps/docker-cache.ts"
import type { DockerCacheRun } from "./steps/docker-cache.schema.ts"
import { log, oneLine } from "./steps/shared.ts"

const GB = 1e9
// machine-cleanup 의 docker_cleanup.ts 와 같다. 38.7GB 를 지우는 데 5분을 넘긴 실측(2026-11-20)이 있다
const PRUNE_MS = 30 * 60_000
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

export type JobIo = {
  limitGb: () => number | false
  // 기다리지 않는 잠금. 다른 작업이 쥐었으면 OwnerLockBusy 를 던진다
  lock: (work: () => Promise<void>) => Promise<void>
  readRun: () => DockerCacheRun | null
  writeRun: (run: DockerCacheRun) => void
  nowMs: () => number
  building: () => boolean
  runtimes: () => Runtime[]
  endpoint: (context: string) => string
  docker: (args: string[], timeoutMs: number) => RunResult
  // orch 의 Docker 빌드 자리를 쥐고 부른다. 자리가 없으면 부르지 않고 null 이다
  withBuildSlot: <T>(work: () => T) => Promise<T | null>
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

// 이 컴퓨터 안에서 이미 켜져 있는 런타임
export function targets(runtimes: Runtime[]): (Runtime & { context: string })[] {
  return runtimes.filter((rt): rt is Runtime & { context: string } => rt.local && rt.state === "running" && rt.context !== null && isLocalEndpoint(rt.endpoint))
}

// 켜진 것으로 보이지 않는 로컬 런타임에 다시 묻는다. detectRuntimes 는 시간 초과나 권한 오류도 꺼진 것으로 내는데,
// 그대로 넘기면 줄이지 못하는 날이 이어져도 아무 기록이 없다. 응답하면 켜진 것으로 고쳐 내고, 꺼졌는지 확인하지 못했으면 이유를 failures 에 넣는다
function recheck(rt: Runtime, failures: string[], io: JobIo): Runtime {
  if (!rt.local || rt.state === "running" || rt.context === null) return rt
  const done = io.docker(["--context", rt.context, "info"], INFO_MS)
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

// 이 클라이언트가 받는 상한 옵션과 빌더 옵션. `docker builder prune --help` 의 옵션 줄에서 찾는다
export function pruneOptions(help: string): { limits: LimitOption[]; builder: boolean } {
  const names = new Set([...help.matchAll(/^\s+(?:-\w, )?(--[\w-]+)/gm)].map((m) => m[1]))
  return { limits: LIMIT_OPTIONS.filter((name) => names.has(name)), builder: names.has("--builder") }
}

// 지우는 명령. 이 파일에서 prune 을 만드는 자리는 여기뿐이고 상한이 없으면 만들지 않는다(머리 주석의 「줄이기」)
export function pruneArgs(context: string, option: LimitOption, limitBytes: number, builder: boolean): string[] {
  if (!Number.isSafeInteger(limitBytes) || limitBytes < GB) throw new Error(`빌드 캐시 상한이 틀려 지우지 않는다: ${limitBytes}`)
  return ["--context", context, "builder", "prune", "-f", ...(builder ? ["--builder", context] : []), option, String(limitBytes)]
}

function cacheSize(context: string, io: JobIo): number | null {
  const done = io.docker(["--context", context, "system", "df", "--format", "{{json .}}"], DF_MS)
  return done.code === 0 ? reclaimableBytes(done.stdout) : null
}

// 상한까지 줄이는 명령을 보낸다. 빌드가 돌면 Busy, 지우지 못했으면 이유를 던진다
function prune(context: string, limitBytes: number, options: ReturnType<typeof pruneOptions>, io: JobIo): void {
  for (const [at, option] of options.limits.entries()) {
    if (io.building()) throw new Busy()
    // 크기를 본 뒤 context 가 다른 엔진으로 바뀌었을 수 있다
    if (!isLocalEndpoint(io.endpoint(context))) throw new Error(`context ${context} 가 이 컴퓨터의 소켓이 아니어서 지우지 않는다`)
    const done = io.docker(pruneArgs(context, option, limitBytes, options.builder), PRUNE_MS)
    if (done.code === 0) return
    if (at + 1 < options.limits.length && NEEDS_NEWER.test(done.stderr)) continue
    throw new Error(`builder prune 이 실패했다: ${firstLine(done)}`)
  }
}

// detectRuntimes 는 context 목록을 읽지 못하면 런타임이 없는 것처럼 낸다. 먼저 읽어 보고 실패면 이유를 던진다
function findRuntimes(io: JobIo): Runtime[] {
  const done = io.docker(["context", "ls", "--format", "{{json .}}"], HELP_MS)
  if (done.code !== 0) throw new Error(`docker context 목록을 읽지 못했다: ${firstLine(done)}`)
  return io.runtimes()
}

type Outcome = { cut: number; returned: number; failures: string[]; busy: boolean }

// 크기를 보고 상한을 넘으면 줄인다. 줄인 양과 실패를 out 에 적고, 지우는 명령을 보냈으면 true 다
async function cutCache(rt: Runtime & { context: string }, limitBytes: number, out: Outcome, io: JobIo): Promise<boolean> {
  const before = cacheSize(rt.context, io)
  if (before === null) throw new Error("빌드 캐시의 크기를 읽지 못해 지우지 않는다")
  if (before <= limitBytes) return false
  const help = io.docker(["--context", rt.context, "builder", "prune", "--help"], HELP_MS)
  const options = pruneOptions(help.code === 0 ? help.stdout : "")
  if (options.limits.length === 0) throw new Error("이 docker 의 builder prune 에서 상한 옵션을 찾지 못해 지우지 않는다")
  // 자리를 쥔 동안의 예외는 값으로 받아 자리를 놓은 뒤 던진다. 시간을 넘겨 끊긴 뒤에도 그때까지 줄인 양을 센다
  const failure = await io.withBuildSlot(() => {
    try {
      prune(rt.context, limitBytes, options, io)
      return { error: undefined }
    } catch (error) {
      return { error }
    }
  })
  if (failure === null || failure.error instanceof Busy) throw new Busy()
  const after = cacheSize(rt.context, io)
  if (after !== null) out.cut = Math.max(0, before - after)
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

async function shrinkRuntime(rt: Runtime & { context: string }, limitBytes: number, io: JobIo): Promise<Outcome> {
  const out: Outcome = { cut: 0, returned: 0, failures: [], busy: false }
  let pruned = false
  try {
    pruned = await cutCache(rt, limitBytes, out, io)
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
export function doneText(label: string, cut: number, returned: number): string | null {
  const parts = [...(cut > 0 ? [`빌드 캐시 ${formatSize(cut)} 를 지웠다`] : []), ...(returned > 0 ? [`VM 디스크 파일을 ${formatSize(returned)} 줄여 맥으로 돌려줬다`] : [])]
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

async function work(io: JobIo): Promise<void> {
  const limitGb = io.limitGb()
  // 다른 루프가 먼저 끝냈거나 그사이 설정을 껐을 수 있다
  if (limitGb === false || doneToday(io.readRun(), limitGb, io.nowMs())) return
  const texts: string[] = []
  const failures: string[] = []
  let busy = false
  try {
    busy = io.building()
    const found = busy ? [] : targets(findRuntimes(io).map((rt) => recheck(rt, failures, io)))
    if (!busy && found.length === 0 && failures.length === 0) return
    for (const rt of found) {
      const out = await shrinkRuntime(rt, Math.floor(limitGb * GB), io)
      busy ||= out.busy
      failures.push(...out.failures.map((reason) => `${rt.label}: ${reason}`))
      const text = doneText(rt.label, out.cut, out.returned)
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
  if (!again) finish(limitGb, failures, io)
}

export async function runDockerCacheJob(io: JobIo): Promise<void> {
  try {
    await io.lock(() => work(io))
  } catch (error) {
    if (error instanceof OwnerLockBusy) return
    io.log(`DOCKER-CACHE-FAIL ${oneLine(error)}`)
  }
}

// 큰 이미지 빌드(slot/docker-slot.ts)와 같은 자리를 기다리지 않고 잡는다. 이 프로세스가 죽으면 등록은 다음 빌드가 지운다
async function withBuildSlot<T>(action: () => T): Promise<T | null> {
  const queue = new Queue(join(machineDir(), "docker-build-slot"), 1, { command: "docker builder prune (docker-cache-job)" })
  try {
    await queue.register(true)
    return (await queue.claim()) ? action() : null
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
  await runDockerCacheJob({
    limitGb: dockerCacheGb,
    lock: (action) => withOwnerLock(join(machineDir(), "docker-cache.lock"), action, { waitMs: 0 }),
    readRun: () => readDockerCache(),
    writeRun: (state) => writeFileAtomic(dockerCacheFile(), JSON.stringify(state)),
    nowMs: () => Date.now(),
    building: () => otherBuild() !== null,
    runtimes: () => detectRuntimes({ localOnly: true }),
    endpoint: (context) => contextEndpoint(context),
    docker: (args, timeoutMs) => run(["docker", ...args], { timeoutMs, killSignal: "SIGKILL" }),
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
  })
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
