// 부모 lifecycle.ts 가 쓰는 옛 번들 판정 상태와 다시 뜰 때의 판정이다. 직접 실행하지 않는다.
// 실패한 진입점과 처음 발견한 시각은 메모리에만 둔다. 사람이 다시 띄우면 다시 시도하기 위해서다.
// 넘기기(이유는 docs/features/orch/loop-self-update/design.md 의 DECISION1): 생존 타이머 중지 → 잠금 주인 확인 → 새 루프 실행 → 잠금 주인 재확인 → pid 잠금 교체 → 새 loop.json 확인 → 옛 루프 종료.
// 실패하면 새 루프를 끝내고 잠금을 되찾는다. 환경 값과 진입점 경로, pid 한 줄 잠금은 번들 사이 계약이다.
// 새 루프의 stderr 는 state/handover.err 로 받는다(handover-err.schema.ts). 실패하면 마지막 줄을 LOOP-UPDATE-FAIL 알림과 loop.log 에 붙인다.
// 성공한 새 루프는 loop.json 을 쓴 뒤 releaseHandoverStderr 로 stderr 를 /dev/null 에 붙여, 캡처 파일에 계속 쓰지 않는다.
import { writeFileAtomic } from "../../../../modules/kit/atomic-write.ts"
import { AsyncLocalStorage } from "node:async_hooks"
import { spawn } from "node:child_process"
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readdirSync, unlinkSync } from "node:fs"
import { basename, join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { bundleVersion } from "../lib/bundle.ts"
import { pathOf } from "../lib/paths.ts"
import { stateFile, type StateFile } from "../lib/state-layout.ts"
import { signalCode, stopping } from "../lib/proc.ts"
import { processes, repoQueues } from "../lib/queue/queue-process.ts"
import { alive, pidFileAlive } from "../lib/process.ts"
import { isLoopProcess, readLoop, registeredRuns, writeLoop } from "../lib/coordinator/loop.ts"
import type { LoopState } from "../core/loop.schema.ts"
import { sendNotice } from "../lib/coordinator/run-notice.ts"
import type { Context } from "./steps/context.ts"
import { iso, log, oneLine } from "./steps/shared.ts"

export const STALE_WAIT_MAX_MS = 60 * 60 * 1000
export const HANDOVER_ENV = "ORCH_LOOP_HANDOVER"
export type SelfUpdate = { target: string | null; since: number | null; failed: string | null; waitReason: string | null }

export function newSelfUpdate(): SelfUpdate {
  return { target: null, since: null, failed: null, waitReason: null }
}

export function heirEntry(bundle: string): string {
  return join(bundle, "skills", "orch", "scripts", "loop", "orch-loop.ts")
}

export function observe(s: SelfUpdate, target: string | null, now: number, own: string): string | null {
  if (target === null) {
    Object.assign(s, newSelfUpdate())
    return null
  }
  if (target === s.target) return null
  s.target = target
  s.failed = null
  s.since ??= now
  return `LOOP-STALE ${bundleVersion(own) ?? "-"} ${bundleVersion(target) ?? "-"} ${heirEntry(target)}`
}

export function decide(input: {
  target: string | null
  failed: string | null
  since: number | null
  now: number
  busy: string | null
  lastCode: number
}): { kind: "none" } | { kind: "wait"; reason: string } | { kind: "go" } {
  if (input.target === null || input.failed === heirEntry(input.target)) return { kind: "none" }
  if (input.lastCode === 2 || (input.since !== null && input.now - input.since >= STALE_WAIT_MAX_MS)) return { kind: "go" }
  return input.busy === null ? { kind: "go" } : { kind: "wait", reason: input.busy }
}

export function busyReason(repo: string): string | null {
  const queue = pathOf("queue", repo)
  let files: string[]
  try {
    files = readdirSync(queue).sort()
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") return "마무리 목록을 읽지 못했다"
    files = []
  }
  for (const file of files) {
    const pr = /^finish-(\d+)\.pid$/.exec(file)?.[1]
    if (pr && pidFileAlive(join(queue, file))) return `마무리 PR ${pr}`
  }
  // 이 저장소의 큐만 본다. 다른 저장소의 큐와 테스트 프로세스는 기다리지 않는다(lib/queue/queue-process.ts 의 repoQueues)
  const list = processes()
  if (list === null) return "프로세스 목록을 읽지 못했다"
  const running = repoQueues(list, repo)[0]
  return running ? `머지 큐 pid ${running.pid}` : null
}

export function updatedText(repoName: string, oldVersion: string, newVersion: string, oldBundle: string, newBundle: string): string {
  const paths = oldVersion === newVersion || oldVersion === "-" || newVersion === "-"
  const old = paths ? `${oldVersion}(${oldBundle})` : oldVersion
  const next = paths ? `${newVersion}(${newBundle})` : newVersion
  return `${repoName} 루프: ${old} → ${next} 으로 다시 떴다`
}

export function failedText(repoName: string, oldVersion: string, newVersion: string, reason: string, entry: string): string {
  return `${repoName} 루프: ${newVersion} 으로 다시 뜨지 못해 ${oldVersion} 으로 계속 돈다. ${reason}. 새 진입점: ${entry}`
}

// 새 루프를 띄우는 함수의 주입 자리다. 테스트가 새 루프를 띄우지 않고 넘기기 판단(잠금 교체, 기다림, 되찾기, 알림)을 볼 때 바꿔 끼운다.
// 바꿔 끼운 함수는 node:child_process 의 spawn 과 같은 인자를 받고 pid 와 exit, error 사건을 내는 값을 돌려준다
export type HeirSpawn = (command: string, args: string[], options: Parameters<typeof spawn>[2]) => Pick<ReturnType<typeof spawn>, "pid" | "on" | "unref">
const heirSpawns = new AsyncLocalStorage<HeirSpawn>()

export function withHeirSpawn<T>(fake: HeirSpawn, action: () => T): T {
  return heirSpawns.run(fake, action)
}

let heir: number | null = null

export function pendingHeir(): number | null {
  return heir
}

// 틱 실패의 원인 줄(lifecycle.ts 의 tickCause)과 같이, 스택과 런타임 경고는 이유가 아니다.
const STDERR_NOISE = /^(?:STALE-BUNDLE |Node\.js v|\(node:\d+\) (?:\[[^\]]+\] )?\w*Warning:|\(Use .*--trace-(?:warnings|deprecation|uncaught)\b)/
const STDERR_LIMIT = 200

function handoverStderr(repo: string): StateFile {
  return stateFile(repo, "handover.err")
}

function lastStderrLine(file: StateFile): string | null {
  try {
    const line = file
      .read((path) => readFileSync(path, "utf8"))
      .split(/\r?\n/)
      .map((item) => item.trim())
      .filter((item) => item && !/^at\s/.test(item) && !STDERR_NOISE.test(item))
      .at(-1)
    return line ? line.slice(0, STDERR_LIMIT) : null
  } catch {
    return null
  }
}

function dropStderr(file: StateFile | null): void {
  if (!file) return
  try {
    file.read((path) => unlinkSync(path))
  } catch {
    /* 없거나 자식이 아직 연 파일이다. 디렉터리 항목만 지운다 */
  }
}

// 새 루프가 loop.json 을 쓴 뒤에 부른다. 캡처 파일이 아니면(터미널, /dev/null) 그대로 둔다.
export function releaseHandoverStderr(): void {
  let stat
  try {
    stat = fstatSync(2)
  } catch {
    return
  }
  if (!stat.isFile()) return
  try {
    const opened = openSync("/dev/null", "w")
    closeSync(2)
    closeSync(opened)
    const again = openSync("/dev/null", "w")
    if (again !== 2) closeSync(again)
  } catch {
    /* 캡처 파일에 계속 써도 루프는 돈다 */
  }
}

function withStderr(reason: string, file: StateFile | null): string {
  if (!file) return reason
  const line = lastStderrLine(file)
  dropStderr(file)
  return line ? `${reason}: ${line}` : reason
}

type HandoverOptions = {
  ctx: Context
  state: LoopState
  lock: StateFile
  entry: string
  hadRuns: boolean
  stopTimer: () => void
  startTimer: () => void
  oldVersion: string
  newVersion: string
  oldBundle: string
  newBundle: string
  // 잠금 읽기·만들기와 인자·대기 한도는 lifecycle 의 기존 규칙을 그대로 쓴다.
  lockPid: (lock: StateFile) => number
  createLock: (lock: string) => boolean
  args: string[]
  waitMs: number
  onHeir?: (pid: number) => void
  noticeSuffix?: string
  // 버전이 그대로인 다시 뜨기다. 왜 다시 떴는지는 부른 쪽이 이미 알렸다
  quiet?: boolean
}

function replaceLock(lock: StateFile, pid: number): void {
  lock.write((path) => writeFileAtomic(path, String(pid)))
}

function notices(opts: HandoverOptions, kind: string, text: string): void {
  for (const run of registeredRuns(opts.ctx.repo)) {
    try {
      sendNotice(kind, null, text, run.run, opts.ctx.repo)
    } catch (e) {
      log(`NOTICE-FAIL ${kind} ${oneLine(e)}`)
    }
  }
}

// 늦게 살아난 자식이 되찾은 잠금 뒤에 loop.json 을 덮지 않도록 종료를 확인한다.
async function endHeir(pid: number): Promise<void> {
  try {
    process.kill(pid, "SIGTERM")
  } catch {
    return
  }
  const until = Date.now() + 5000
  while (alive(pid) && Date.now() < until) await sleep(100)
  if (alive(pid)) {
    try {
      process.kill(pid, "SIGKILL")
    } catch {
      /* 이미 끝났다 */
    }
  }
}

export async function handOver(opts: HandoverOptions): Promise<"handed" | "failed" | "lost"> {
  const { ctx, state, lock } = opts
  opts.stopTimer()
  let reason: string | null = null
  let exited: number | null = null
  let failed: string | null = null
  let pid: number | undefined
  let stderrFile: StateFile | null = null
  const lose = (): "lost" => {
    dropStderr(stderrFile)
    stderrFile = null
    return "lost"
  }
  // 잠금을 쥔 다른 루프의 pid. 잠금이 없거나 루프가 아닌 pid 가 적혀 있으면 null 이다. 그때 끝내면 도는 루프가 하나도 남지 않는다
  const otherHolder = (): number | null => {
    const holder = opts.lockPid(lock)
    return holder !== process.pid && holder !== pid && isLoopProcess(holder) !== false ? holder : null
  }
  // 상태를 쓰기 전에 본다. 잠금을 잃었으면 loop.json 도 새 주인의 것이다
  const before = otherHolder()
  if (before !== null) {
    log(`LOOP-HANDOVER-LOST ${before}`)
    return lose()
  }
  state.alive_at = iso()
  writeLoop(ctx.repo, state)
  try {
    if (!existsSync(opts.entry)) reason = "진입점이 없다"
    else {
      const file = handoverStderr(ctx.repo)
      let stderrFd: number | null = null
      try {
        stderrFd = file.write((path) => openSync(path, "w"))
        stderrFile = file
      } catch {
        stderrFd = null
      }
      try {
        const child = (heirSpawns.getStore() ?? spawn)(process.execPath, ["--disable-warning=ExperimentalWarning", opts.entry, ...opts.args, "--foreground"], {
          cwd: ctx.repo,
          detached: true,
          stdio: ["ignore", "ignore", stderrFd ?? "ignore"],
          env: { ...process.env, ORCH_LOOP_BOUND: JSON.stringify("bound_run" in state ? { run: state.bound_run } : {}), [HANDOVER_ENV]: JSON.stringify({ from: process.pid, had_runs: opts.hadRuns }) },
        })
        child.on("exit", (code, signal) => {
          exited = code ?? signalCode(signal ?? "SIGTERM")
        })
        child.on("error", (e) => {
          failed = e.message
        })
        child.unref()
        pid = child.pid
        heir = pid ?? null
        if (pid !== undefined) opts.onHeir?.(pid)
        if (pid !== undefined) {
          // 띄우는 사이 다른 루프가 잠금을 얻었으면 덮어쓰지 않는다
          const taken = otherHolder()
          if (taken !== null) {
            await endHeir(pid)
            heir = null
            log(`LOOP-HANDOVER-LOST ${taken}`)
            return lose()
          }
          replaceLock(lock, pid)
        }
        const until = Date.now() + opts.waitMs
        for (;;) {
          // 신호 처리기가 새 루프도 끝낸다. 이 경로에서는 잠금·상태를 다시 쓰지 않는다.
          if (stopping()) return lose()
          if (pid !== undefined && Number(readLoop(ctx.repo)?.pid) === pid) {
            log(`LOOP-HANDOVER ${pid} ${opts.oldVersion} ${opts.newVersion}`)
            if (!opts.quiet) notices(opts, "LOOP-UPDATED", updatedText(basename(ctx.repo), opts.oldVersion, opts.newVersion, opts.oldBundle, opts.newBundle) + (opts.noticeSuffix || ""))
            heir = null
            dropStderr(stderrFile)
            stderrFile = null
            return "handed"
          }
          if (failed !== null) {
            reason = `띄우지 못했다: ${failed}`
            break
          }
          if (exited !== null) {
            reason = `종료 코드 ${exited}`
            break
          }
          if (Date.now() >= until) {
            reason = `${opts.waitMs / 1000}초 안에 loop.json 을 쓰지 않았다`
            break
          }
          await sleep(100)
        }
      } finally {
        if (stderrFd !== null) closeSync(stderrFd)
      }
    }
  } catch (e) {
    reason = `띄우지 못했다: ${oneLine(e)}`
  }
  if (pid !== undefined) await endHeir(pid)
  heir = null
  if (stopping()) return lose()
  const holder = otherHolder()
  if (holder !== null) {
    log(`LOOP-HANDOVER-LOST ${holder}`)
    return lose()
  }
  if (lock.read(existsSync)) replaceLock(lock, process.pid)
  else if (!lock.write(opts.createLock)) {
    log(`LOOP-HANDOVER-LOST ${opts.lockPid(lock)}`)
    return lose()
  }
  writeLoop(ctx.repo, state)
  opts.startTimer()
  // 자식이 끝난 뒤에 읽는다. 종료가 출력을 파일에 남긴 다음이다.
  reason = withStderr(reason!, stderrFile)
  stderrFile = null
  log(`LOOP-UPDATE-FAIL ${reason}`)
  notices(opts, "LOOP-UPDATE-FAIL", failedText(basename(ctx.repo), opts.oldVersion, opts.newVersion, reason, opts.entry))
  return "failed"
}
