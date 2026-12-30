// 상주 루프의 틱(--tick)을 테스트 프로세스에서 돌리는 도우미. git 은 메모리 가짜(modules/testkit/git-memory.ts)가 답한다.
// 실제 git, 가짜 orca 실행 파일, 틱 서버를 띄우지 않는다(테스트에서 프로세스를 띄우지 않는다, 사용자 결정 2026-12-14).
//
// memoryLoopRepo 는 bare origin(<dest>-origin.git)과 그것을 clone 한 저장소(<dest>)를 메모리 git 에 만든다. origin/HEAD 가 main 을 가리킨다.
// tickCall 은 loop-inproc.ts 의 loopCall 로 main 을 부른다. runner 는 아래 차례로 답한다.
//   orca       opts.orca 가 준 함수. argv 의 첫 칸이 env.ORCA 인 호출이다. 함수가 undefined 를 내면 거절한다
//   asyncOrca  runAsync 로 부른 orca. undefined 를 내면 동기 orca 로 넘긴다. 없으면 동기 orca 를 그대로 쓴다
//   asyncWorkerSend  runAsync 로 부른 orch worker send. 없으면 동기 workerSend 로 넘긴다
//   git        메모리 git. 루프가 git-exec 로 부르는 git 도 같은 곳으로 간다
//   ps         opts.ps 의 줄(기본은 빈 목록). env.PS 로 준 경로도 같다
//   orch worker send   틱이 worker 에게 보내는 `node bin/orch.ts worker send` 다. opts.workerSend 가 받은 인자(--dispatch 부터)로 답한다.
//                      보내기 자체(Orca 호출, 본문 끝의 후속 지시 줄)는 worker/send-to-worker.spec.ts 가 본다
//   node <파일>  env 의 CLEANUP_SWEEP, BOARD_SYNC 처럼 테스트가 정한 보조 스크립트와, 루프가 시작할 때 띄우는 설정 참고 파일 생성기(config/config-reference.ts)다. 아무것도 하지 않고 0 으로 끝난다. argv 는 scripts 에 남는다
//   그 밖      opts.extra 가 답하지 않으면 거절로 남는다(spawned)
// runAsync 로 띄우는 orch 스크립트(보드 동기화, 보드 따라가기)는 그 main 을 같은 프로세스에서 부른다(fixtures/orch-script-inproc.ts).
// 그 스크립트가 부르는 git, orca, GitHub 도 같은 가짜가 답한다
// GitHub 는 env.GITHUB_MEMORY 의 명세(fixtures/github-spec.ts)를 메모리 모델로 바꿔 끼운다.
// 저장소 핸들러(<orch 루트>/hooks/<이벤트>.ts)는 opts.hook 이 같은 프로세스에서 답한다. 파일은 있어야 핸들러로 찾는다.

import { mkdirSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import type { HookExec } from "../../scripts/lib/coordinator/events.ts"
import { withHookExec } from "../../scripts/lib/coordinator/events.ts"
import type { RunOptions, RunResult, Runner } from "../../scripts/lib/proc.ts"
import { MemoryGit } from "../../../../modules/testkit/git-memory.ts"
import { withMemorySpec } from "../fixtures/github-spec.ts"
import { inprocAsyncRunner } from "../fixtures/orch-script-inproc.ts"
import { inProcessTick, loopCall } from "./loop-inproc.ts"
import type { TickRunner } from "../../scripts/loop/lifecycle.ts"
import type { InProcessResult } from "./in-process.ts"

export type Repo = { origin: string; dir: string }

const done = (code: number, stdout = "", stderr = ""): RunResult => ({ code, stdout, stderr, timedOut: false })

// 메모리 git 에 bare origin 과 그 clone 을 만든다. files 는 첫 커밋에 넣는 파일이다(없으면 빈 커밋)
export function memoryLoopRepo(git: MemoryGit, dest: string, files: Record<string, string> = {}): Repo {
  const origin = `${dest}-origin.git`
  const seed = `${dest}-seed`
  must(git, ["init", "-q", "--bare", "-b", "main", origin])
  must(git, ["clone", "-q", origin, seed])
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(seed, name)), { recursive: true })
    writeFileSync(join(seed, name), text)
  }
  if (Object.keys(files).length > 0) must(git, ["add", "-A"], seed)
  must(git, ["commit", "-q", ...(Object.keys(files).length > 0 ? [] : ["--allow-empty"]), "-m", "init"], seed)
  must(git, ["push", "-q", "origin", "HEAD:refs/heads/main"], seed)
  must(git, ["clone", "-q", origin, dest])
  return { origin, dir: dest }
}

// 실패하면 던지는 git 호출. 출력을 낸다
export function must(git: MemoryGit, args: string[], cwd?: string, env?: Record<string, string>): string {
  const result = git.run(args, { cwd, env })
  if (result.code !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`)
  return result.stdout
}

export type TickOptions = {
  env: NodeJS.ProcessEnv
  cwd?: string
  gitRunner?: Runner
  orca?: (args: string[]) => RunResult | undefined
  // runAsync 로 부른 orca. undefined 를 내면 동기 orca 로 넘긴다
  asyncOrca?: (args: string[], opts: RunOptions) => Promise<RunResult | undefined>
  ps?: () => string
  hook?: HookExec
  extra?: (argv: string[], opts: RunOptions) => RunResult | undefined
  workerSend?: (args: string[]) => RunResult
  // runAsync 로 부른 worker send. undefined 가 아니라 결과를 내면 동기 workerSend 로 넘기지 않는다
  asyncWorkerSend?: (args: string[]) => RunResult
  // 이 호출 동안의 Date.now
  now?: number
  // --foreground 의 틱을 돌릴 함수. 기본은 loop-inproc.ts 의 inProcessTick(같은 프로세스)이다
  tick?: TickRunner
  // 보조 스크립트 호출(node <파일> ...)을 남긴다
  scripts?: string[][]
}

// 루프 main 을 한 번 부른다. argv 는 --repo 부터다
export function tickCall(git: MemoryGit, argv: string[], opts: TickOptions): Promise<InProcessResult> {
  const env = opts.env
  const runner = (args: string[], runOpts: RunOptions, refuse: Runner): RunResult => {
    if (env.ORCA && args[0] === env.ORCA) return opts.orca?.(args.slice(1)) ?? refuse(args, runOpts)
    if (basename(args[0]) === "git") return opts.gitRunner ? opts.gitRunner(args, runOpts) : git.run(args.slice(1), { cwd: runOpts.cwd })
    if (args[0] === "ps" || (env.PS && args[0] === env.PS)) return done(0, opts.ps?.() ?? "")
    if (args[0] === process.execPath) {
      const bin = args.findIndex((a) => a.endsWith("/bin/orch.ts"))
      if (bin > 0 && args[bin + 1] === "worker" && args[bin + 2] === "send" && opts.workerSend) return opts.workerSend(args.slice(bin + 3))
      const file = args.find((a, i) => i > 0 && !a.startsWith("-"))
      if (file && ([env.CLEANUP_SWEEP, env.BOARD_SYNC].includes(file) || file.endsWith("/config/config-reference.ts"))) {
        opts.scripts?.push(args.slice(1))
        return done(0)
      }
    }
    return opts.extra?.(args, runOpts) ?? refuse(args, runOpts)
  }
  const hook: HookExec = opts.hook ?? (async (args) => ({ code: 127, stdout: "", stderr: `핸들러를 띄우지 않는다: ${args.join(" ")}\n` }))
  const asyncRunner = (args: string[], runOpts: RunOptions, sync: Runner) =>
    inprocAsyncRunner(async (a, o) => {
      if (env.ORCA && a[0] === env.ORCA && opts.asyncOrca) {
        const answered = await opts.asyncOrca(a.slice(1), o)
        if (answered !== undefined) return answered
      }
      if (a[0] === process.execPath && opts.asyncWorkerSend) {
        const bin = a.findIndex((arg) => arg.endsWith("/bin/orch.ts"))
        if (bin > 0 && a[bin + 1] === "worker" && a[bin + 2] === "send") return opts.asyncWorkerSend(a.slice(bin + 3))
      }
      return sync(a, o)
    })(args, runOpts)
  return withMemorySpec(env, () => withHookExec(hook, () => loopCall(argv, { env: envOverlay(env), cwd: opts.cwd, now: opts.now, runner, asyncRunner, tick: opts.tick ?? inProcessTick })))
}

// loopCall 의 env 는 지금 환경 위에 덮는다. 테스트가 지운 키(ORCH_DIR 처럼)는 undefined 로 넘겨 지운다
function envOverlay(env: NodeJS.ProcessEnv): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = { ...env }
  for (const key of ["ORCH_DIR", "ORCH_REAL_ORCA", "NODE_OPTIONS", "GH_REPO", "ORCA_TERMINAL_HANDLE"]) if (!(key in env)) out[key] = undefined
  return out
}

// 출력의 마지막 줄을 JSON 으로 읽는다
export function lastJson(result: { stdout: string }): Record<string, unknown> {
  return JSON.parse(result.stdout.trim().split("\n").at(-1) ?? "") as Record<string, unknown>
}
