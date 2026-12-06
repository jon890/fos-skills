// 스크립트 fixture(*-run.ts)를 테스트 파일마다 한 번만 띄우고 호출을 그 프로세스에서 돌린다.
//
// 왜 필요한가:
//   호출마다 node 를 새로 띄우면 시작과 스크립트 모듈 그래프 로드에 매번 수백 ms 가 든다. 서버는 모듈을 한 번만 읽고
//   호출마다 cwd, 환경, 시계, 출력을 바꿔 fixture 의 serve(argv) 를 부른다. 호출하는 쪽은 spawnSync 처럼 동기로 받는다.
//   한 파일 안에서 동시에 도는 테스트는 scriptServerPool 로 서버 여러 개에 나눠 비동기로 받는다.
//
// 같은 프로세스에서 보지 못하는 것(호출자가 실제 실행으로 넘긴다):
//   진입점 계약(인자 해석과 종료 코드를 실제 명령으로 보는 대표 테스트), stdin 입력, NODE_OPTIONS preload,
//   프로세스 수명과 신호, 같은 pid 를 다시 쓰면 안 되는 잠금. 서버의 pid 는 호출마다 같다.
//
// 요청과 응답은 서버 폴더의 파일로 주고받는다. 호출자는 응답 파일이 생길 때까지 Atomics.wait(비동기면 setTimeout)로 짧게 잠들며 기다린다.
// 서버가 죽거나 시간 한도를 넘기면 서버를 끝내고 다음 호출에서 새로 띄운다.

import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const SERVER = fileURLToPath(new URL('./script-server-main.ts', import.meta.url))

export type ServerResult = { code: number | null; stdout: string; stderr: string; timedOut: boolean }
export type ServerCall = { env: NodeJS.ProcessEnv; cwd: string; now?: number; timeoutMs?: number }

export type ScriptServer = {
  call(argv: string[], opts: ServerCall): ServerResult
  // call 과 같지만 기다리는 동안 테스트 프로세스의 이벤트 루프를 막지 않는다. 한 서버에서 호출을 겹쳐 부르지 않는다
  callAsync(argv: string[], opts: ServerCall): Promise<ServerResult>
  // 떠 있는 서버의 pid. 서버가 없으면 null 이다. 호출이 상태 파일에 서버 pid 를 적을 때 테스트 정리가 서버를 끄지 않게 쓴다
  pid(): number | null
  close(): void
}

const pause = new Int32Array(new SharedArrayBuffer(4))

// fixture 는 serve(argv): Promise<number> 를 내보내는 모듈이다
export function scriptServer(fixture: string): ScriptServer {
  let child: ChildProcess | null = null
  let dir = ''
  let seq = 0
  const close = () => {
    if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    child = null
    if (dir) rmSync(dir, { recursive: true, force: true })
    dir = ''
  }
  process.on('exit', close)
  const ensure = () => {
    if (child && child.exitCode === null && child.signalCode === null) return
    close()
    dir = mkdtempSync(join(tmpdir(), 'script-server-'))
    const env = { ...process.env }
    delete env.NODE_OPTIONS
    delete env.NODE_TEST_CONTEXT
    child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', SERVER, fixture, dir], { env, stdio: 'ignore' })
    child.unref()
  }
  // 요청 파일을 쓰고 응답을 기다리는 데 필요한 값을 낸다
  const send = (argv: string[], opts: ServerCall) => {
    ensure()
    const id = ++seq
    const request = join(dir, `req-${id}.json`)
    const env: Record<string, string> = {}
    for (const [key, value] of Object.entries(opts.env)) if (value !== undefined) env[key] = value
    writeFileSync(`${request}.tmp`, JSON.stringify({ argv, env, cwd: opts.cwd, now: opts.now ?? null }))
    renameSync(`${request}.tmp`, request)
    return { response: join(dir, `res-${id}.json`), until: Date.now() + (opts.timeoutMs ?? 60_000), server: child! }
  }
  // 응답 전에 서버가 끝났거나 시간 한도를 넘겼으면 그 결과를 낸다
  const failed = (server: ChildProcess, until: number): ServerResult | null => {
    // 동기로 기다리는 동안 이벤트 루프가 돌지 않아 exitCode 가 갱신되지 않는다. 서버가 끝날 때 남기는 표시 파일로 본다
    if (server.exitCode !== null || server.signalCode !== null || existsSync(join(dir, 'exited')) || !alive(server.pid)) {
      const log = existsSync(join(dir, 'server.log')) ? readFileSync(join(dir, 'server.log'), 'utf8') : ''
      close()
      return { code: null, stdout: '', stderr: `script-server: 서버가 끝났다\n${log}`, timedOut: false }
    }
    if (Date.now() > until) {
      close()
      return { code: null, stdout: '', stderr: 'script-server: 시간 한도를 넘겼다\n', timedOut: true }
    }
    return null
  }
  const take = (response: string): ServerResult => {
    const result = JSON.parse(readFileSync(response, 'utf8')) as ServerResult
    unlinkSync(response)
    return result
  }
  const call = (argv: string[], opts: ServerCall): ServerResult => {
    const { response, until, server } = send(argv, opts)
    while (!existsSync(response)) {
      const stop = failed(server, until)
      if (stop) return stop
      Atomics.wait(pause, 0, 0, 2)
    }
    return take(response)
  }
  const callAsync = async (argv: string[], opts: ServerCall): Promise<ServerResult> => {
    const { response, until, server } = send(argv, opts)
    while (!existsSync(response)) {
      const stop = failed(server, until)
      if (stop) return stop
      await sleep(2)
    }
    return take(response)
  }
  const pid = () => child && child.exitCode === null && child.signalCode === null ? child.pid ?? null : null
  return { call, callAsync, pid, close }
}

export type ScriptServerPool = {
  call(argv: string[], opts: ServerCall): Promise<ServerResult>
  close(): void
}

// 한 파일 안에서 동시에 도는 테스트가 비동기로 부를 때 쓴다. 서버를 size 개까지 띄우고 쉬는 서버에 호출을 하나씩 준다.
// 서버 하나는 호출을 하나씩만 돈다. 스크립트의 main 은 모듈 상태를 써서 같은 프로세스의 동시 호출을 받지 않는다
export function scriptServerPool(fixture: string, size: number): ScriptServerPool {
  const servers: ScriptServer[] = []
  const idle: ScriptServer[] = []
  const waiting: ((server: ScriptServer) => void)[] = []
  const acquire = (): Promise<ScriptServer> => {
    const ready = idle.pop()
    if (ready) return Promise.resolve(ready)
    if (servers.length < size) {
      const server = scriptServer(fixture)
      servers.push(server)
      return Promise.resolve(server)
    }
    return new Promise((resolve) => waiting.push(resolve))
  }
  const release = (server: ScriptServer) => {
    const next = waiting.shift()
    if (next) next(server)
    else idle.push(server)
  }
  const call = async (argv: string[], opts: ServerCall): Promise<ServerResult> => {
    const server = await acquire()
    try {
      return await server.callAsync(argv, opts)
    } finally {
      release(server)
    }
  }
  return { call, close: () => { for (const server of servers) server.close() } }
}

function alive(pid: number | undefined): boolean {
  if (!pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
