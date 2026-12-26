// 상주 루프(scripts/loop/orch-loop.ts)를 테스트 프로세스 안에서 부르는 도우미. 자식 프로세스를 띄우지 않는다(test-speed 스펙 DECISION20).
//
// loopCall 은 in-process.ts 의 inProcess 로 main 을 부른다. --foreground 의 틱은 tick 으로 준 함수가 돈다.
// 호출이 건 프로세스 처리기(잠금 풀기, 신호)는 호출이 끝나면 떼고, exit 처리기는 프로세스가 끝날 때처럼 부른다.
// 같은 pid 가 잠금과 loop.json 에 남으므로, 프로세스마다 다른 pid 를 기대하는 수명과 신호 동작은 이 도우미로 보지 않는다.
//
// fakeOrca 는 루프가 부르는 orca 하위 명령에 상태로 답하는 runner 조각이다. 받은 argv 는 calls 에 남는다.
// 틱의 디스크 알림(steps/disk-notice.ts)은 실제 디스크 여유를 읽는다. 여유가 적은 컴퓨터에서 테스트가 기대하지 않은 DISK-LOW 가 나가지 않게
// loopCall 은 알림 기준이 0 인 머신 설정(QUIET_DISK)을 기본으로 준다. ORCH_MACHINE_CONFIG 를 스스로 주는 테스트는 그 파일에 QUIET_DISK 를 함께 적는다.
// tickOf 는 틱 자식을 이 프로세스에서 main(--tick) 으로 돌리는 TickRunner 다. 출력을 받아 결과로 낸다.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { fileURLToPath } from "node:url"
import { orchContext, orchOutput, takeEntrySignals } from "../../scripts/lib/bundle.ts"
import { withReferenceSpawn } from "../../scripts/lib/config-reference-stamp.ts"
import { withProbe } from "../../scripts/lib/distribution/multi-mac-policy.ts"
import { run } from "../../scripts/lib/proc.ts"
import { withGitExec } from "../../../../modules/kit/git-exec.ts"
import type { RunOptions, RunResult, Runner } from "../../scripts/lib/proc.ts"
import type { TickRunner } from "../../scripts/loop/lifecycle.ts"
import { main, reportError } from "../../scripts/loop/orch-loop.ts"
import { setLogFile } from "../../scripts/loop/steps/shared.ts"
import { inProcess, testReport } from "./in-process.ts"
import type { InProcessOptions, InProcessResult } from "./in-process.ts"
import { repoGit } from "./repo-git.ts"
import { noticeHead } from "./notice-head.ts"
import { unknownFlag } from "./orca-flags.ts"

export const LOOP_SCRIPT = fileURLToPath(new URL("../../scripts/loop/orch-loop.ts", import.meta.url))

// 디스크 알림을 끄는 머신 설정
export const QUIET_DISK = { machine: { disk_free_gb: 0 } }

// 머신 설정의 폴더에는 다른 상태(docker-created)도 쓰므로 저장소 밖 임시 폴더에 둔다. 프로세스가 끝나면 지운다
const machineConfigDir = mkdtempSync(join(tmpdir(), "orch-loop-machine-config-"))
process.on("exit", () => rmSync(machineConfigDir, { recursive: true, force: true }))
const quietDiskConfig = join(machineConfigDir, "config.json")
writeFileSync(quietDiskConfig, JSON.stringify(QUIET_DISK))

const PROCESS_EVENTS = ["exit", "SIGTERM", "SIGINT", "SIGHUP", "uncaughtException", "unhandledRejection"] as const

export type Json = Record<string, unknown>
export type CallRunner = NonNullable<InProcessOptions["runner"]>

const reply = (result: unknown): RunResult => ({ code: 0, stdout: `${JSON.stringify({ ok: true, result })}\n`, stderr: "", timedOut: false })
const fail = (stderr: string, stdout = ""): RunResult => ({ code: 1, stdout, stderr, timedOut: false })

// orca 가짜의 상태. 빠진 칸은 빈 목록으로 답한다. fail 이면 모든 호출이 실패한다
export type OrcaState = {
  fail?: boolean
  send_fail?: boolean
  bound?: string | null
  messages?: Json[]
  statuses?: Json[]
  tasks?: Json[]
  workers?: Json[]
  runs?: Json[]
  terminals?: Json[]
  repos?: Json[]
}

export type FakeOrca = { state: OrcaState; calls: string[][]; runner: (refuse: Runner) => Runner; sent: () => { kind: unknown; text: string }[] }

export function fakeOrca(state: OrcaState = {}): FakeOrca {
  const calls: string[][] = []
  const fake: FakeOrca = {
    state,
    calls,
    runner:
      (refuse) =>
      (argv, opts = {}) => {
        if (basename(argv[0]) !== "orca" && argv[0] !== process.env.ORCA) return refuse(argv, opts)
        const args = argv.slice(1)
        calls.push(args)
        const refused = unknownFlag(args)
        if (refused) return refused
        const st = fake.state
        if (st.fail) return fail("offline\n")
        const sub = args[1]
        if (sub === "send") return st.send_fail ? fail("send offline\n") : reply({ message: { id: "notice" } })
        if (sub === "run-current") return reply({ run: st.bound ? { id: st.bound } : null })
        if (sub === "check" && args.includes("--all") && args.some((a) => a.split(",").includes("status"))) return reply({ messages: st.statuses ?? [] })
        if (sub === "check" && args.includes("--all")) return reply({ messages: st.messages ?? [] })
        if (sub === "check") return reply({ messages: [] })
        if (sub === "task-list") return reply({ tasks: st.tasks ?? [] })
        if (sub === "worker-list") return reply({ workers: st.workers ?? [], page: {} })
        if (sub === "run-list") return reply({ runs: st.runs ?? [] })
        if (args[0] === "repo" && sub === "list") return reply({ repos: st.repos ?? [] })
        if (args[0] === "terminal" && sub === "list") return reply({ terminals: st.terminals ?? [] })
        return reply({})
      },
    // orca send 로 보낸 알림. payload 의 kind 와 본문
    sent: () =>
      calls.flatMap((args) =>
        args[1] === "send" && args.includes("--payload") ? [{ kind: (JSON.parse(args[args.indexOf("--payload") + 1]) as Json).kind, text: noticeHead(args[args.indexOf("--body") + 1]) }] : [],
      ),
  }
  return fake
}

// runner 조각을 잇는다. 앞 조각이 모르는 명령은 다음 조각으로, 마지막은 refuse 로 간다
export function chain(...parts: ((refuse: Runner) => Runner)[]): CallRunner {
  return (argv, opts, refuse) => parts.reduceRight<Runner>((next, part) => part(next), refuse)(argv, opts)
}

// 보드 위치를 찾는 git, 인계 정책의 외부 명령, 설정 참고 파일 생성기도 runner 에서 답한다.
function viaRun<T>(action: () => T): T {
  const reference = ((command: string, args: readonly string[]) => {
    const done = run([command, ...args])
    return { pid: 0, output: [], stdout: "", stderr: "", status: done.code, signal: null }
  }) as unknown as Parameters<typeof withReferenceSpawn>[0]
  return withProbe(
    (command, args, opts) => {
      const result = run([command, ...args], { cwd: opts.cwd, timeoutMs: opts.timeout, maxBuffer: opts.maxBuffer })
      return { status: result.code, stdout: result.stdout }
    },
    () =>
      withGitExec(
        (args, opts) => run(["git", ...args], { cwd: opts.cwd, input: opts.input }),
        () => withReferenceSpawn(reference, action),
      ),
  )
}

// 루프 main 을 한 번 부른다. env 는 지금 환경 위에 덮고(ORCH_MACHINE_CONFIG 가 어느 쪽에도 없으면 quietDiskConfig 다), runner 는 run 과 runAsync 가 부를 가짜다(기본은 저장소 위치만 답한다).
// --once 없는 --foreground 는 테스트가 Run 등록을 지울 때까지 돈다. 그동안 출력을 가로채지 않는다(in-process.ts 의 passOutput). opts.passOutput 으로 바꾼다
// argv 대신 함수를 주면 그 함수를 같은 감싸기 안에서 부른다. 여러 세션의 main 을 함께 돌리는 경합 테스트가 쓴다(loop-harness.ts 의 sessions)
export async function loopCall(
  argv: string[] | (() => Promise<number>),
  opts: { env?: InProcessOptions["env"]; cwd?: string; runner?: CallRunner; asyncRunner?: InProcessOptions["asyncRunner"]; tick?: TickRunner; now?: number; passOutput?: boolean } = {},
): Promise<InProcessResult> {
  const before = new Map(PROCESS_EVENTS.map((event) => [event, new Set(process.listeners(event))]))
  try {
    const call = typeof argv === "function" ? argv : () => main(argv, undefined, LOOP_SCRIPT, opts.tick)
    return await inProcess(() => viaRun(call), {
      env: { ORCH_MACHINE_CONFIG: process.env.ORCH_MACHINE_CONFIG ?? quietDiskConfig, ...opts.env },
      cwd: opts.cwd,
      now: opts.now,
      passOutput: opts.passOutput ?? (Array.isArray(argv) && argv.includes("--foreground") && !argv.includes("--once")),
      runner: opts.runner ?? ((args, runOpts, refuse) => repoGit(refuse)(args, runOpts)),
      asyncRunner: opts.asyncRunner,
    })
  } finally {
    for (const event of PROCESS_EVENTS) {
      for (const listener of process.listeners(event)) {
        if (before.get(event)!.has(listener)) continue
        process.removeListener(event, listener as (...args: unknown[]) => void)
        if (event === "exit") (listener as (code: number) => void)(0)
      }
    }
    setLogFile(null)
  }
}

// 틱 자식을 이 프로세스에서 돌린다. 새 프로세스였다면 비어 있을 값(로그 파일, 진입 신호)을 비우고, 출력을 받아 결과로 낸다.
// inProcess 안에서 부르므로 run 가짜는 바깥 호출의 것을 그대로 쓴다. 잡지 않은 예외는 진입점처럼 종료 코드 1 이 된다
export const inProcessTick: TickRunner = async (args) => {
  const savedLog = setLogFile(null)
  const savedContext = orchContext()
  const savedOutput = orchOutput()
  takeEntrySignals()
  const out = process.stdout.write
  const err = process.stderr.write
  let stdout = ""
  let stderr = ""
  const text = (data: string | Uint8Array) => (typeof data === "string" ? data : Buffer.from(data).toString())
  const done = (rest: unknown[]) => {
    const callback = rest.find((value) => typeof value === "function") as (() => void) | undefined
    if (callback) queueMicrotask(callback)
  }
  process.stdout.write = ((data: string | Uint8Array, ...rest: unknown[]) => {
    // node --test 의 결과 보고는 가로채지 않는다(in-process.ts 의 testReport)
    if (testReport(data)) return out.call(process.stdout, data, ...(rest as []))
    stdout += text(data)
    done(rest)
    return true
  }) as typeof out
  process.stderr.write = ((data: string | Uint8Array, ...rest: unknown[]) => {
    stderr += text(data)
    done(rest)
    return true
  }) as typeof err
  const savedExitCode = process.exitCode
  let code: number
  try {
    code = await main(args, undefined, LOOP_SCRIPT)
  } catch (e) {
    reportError(e)
    code = 1
  } finally {
    process.stdout.write = out
    process.stderr.write = err
    process.exitCode = savedExitCode
    setLogFile(savedLog)
    process.env.ORCH_CONTEXT = Object.entries(savedContext)
      .map(([key, value]) => `${key}=${value}`)
      .join(" ")
    process.env.ORCH_OUTPUT = savedOutput
    takeEntrySignals()
  }
  return { code, stdout, stderr, timedOut: false }
}

// 정해 둔 결과를 내는 틱. 틱 자식의 출력 해석과 알림 판단만 볼 때 쓴다
export function scriptedTick(next: (args: string[], opts: RunOptions) => Partial<RunResult>): TickRunner {
  return async (args, opts) => ({ code: 0, stdout: "", stderr: "", timedOut: false, ...next(args, opts) })
}
