// 대상 컴퓨터의 셸 연결. ssh 한 번(이 컴퓨터가 대상이면 `sh` 한 번)을 열어 두고 명령을 하나씩 보내 종료 코드와 출력을 받는다.
// 서버에는 `sh` 와 표준 명령만 있으면 된다. 판단은 모두 부르는 쪽이 한다.
//
// 명령마다 셸에 한 번 쓴다: `'인자' '인자' </dev/null` 뒤에 표준 출력과 표준 오류 양쪽에 끝 표시를 낸다.
// 표시는 연결마다 임의로 정해 명령의 출력과 섞이지 않는다. 답을 기다리지 않고 여러 명령을 보내도 순서대로 돈다.
//
// 잠금을 주면 셸 자체를 flock 으로 감싼다. 연결을 닫거나 끊기면 셸이 끝나 잠금도 풀린다.
// 끊긴 것을 서버가 늦게 알면 잠금이 남으므로 셸의 수명을 LOCKED_SHELL_SEC 로 묶는다.

import { randomBytes } from "node:crypto"
import { openPipe, type Pipe, type RunResult } from "../io.ts"

export const LOCK_WAIT_SEC = 300
// 설정의 잠금을 얻지 못했다
export const LOCK_FAILED = 75
// 다른 정리가 돌고 있다
export const COMMON_LOCK_FAILED = 76
// 서버의 flock 을 쓸 수 없다
export const LOCK_UNUSABLE = 77
export const SSH_FAILED = 255
export const LOCKED_SHELL_SEC = 900
// 어느 서버에나 있고 누구나 읽을 수 있어 접속한 사용자가 달라도 같은 잠금이다. 있는 폴더를 잠그므로 파일이 생기지 않는다
export const COMMON_LOCK = "/"

export const SSH_OPTIONS = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=4", "-T"]

// host 가 null 이면 이 컴퓨터다
export type Where = { host: string | null }
// common 이면 공통 잠금, path 가 있으면 그 잠금도 이어서 잡는다
export type Lock = { path?: string }

// 셸 작은따옴표 인용
export const shq = (text: string): string => `'${text.replace(/'/g, `'\\''`)}'`

// `~/` 로 시작하면 대상 컴퓨터의 $HOME 아래로 푼다
export const shPath = (path: string): string => (path.startsWith("~/") ? `"$HOME"/${shq(path.slice(2))}` : shq(path))

// 설정의 잠금을 실제로 잡았으면 그 안에서 도는 명령에 1 로 넘어간다
export const DEPLOY_LOCK_ENV = "MACHINE_CLEANUP_DEPLOY_LOCK"

// 설정의 잠금을 잡고 뒤의 명령을 돌린다. 파일이 없으면 만들지 않고 그대로 돌린다. 만들면 틀린 경로도 다음 조사부터 배포 잠금으로 보인다.
// 기다리는 동안 앞 배포가 파일을 지웠거나 다시 만들었으면 잡은 것은 아무도 보지 않는 옛 파일이다. 그때는 처음부터 다시 본다.
// 폴더를 볼 권한이 없으면 있는지 알 수 없으므로 읽지 못하는 것으로 보고 멈춘다
const WITH_DEPLOY_LOCK = [
  `l=$1; shift; unset ${DEPLOY_LOCK_ENV}`,
  "for n in 1 2 3; do",
  // 있는 폴더가 나올 때까지 올라간다. 그 폴더를 볼 수 있으면 잠금 파일은 정말 없는 것이다.
  // 링크는 가리키는 곳을 볼 수 없어도 -e 가 거짓이라, 거기서 멈춰 없는 것으로 보지 않는다
  'p=${l%/*}; while [ -n "$p" ] && ! [ -e "$p" ] && ! [ -L "$p" ]; do p=${p%/*}; done',
  '{ [ -e "$l" ] || [ -L "$l" ] || ! [ -x "$p/" ]; } || exec "$@"',
  `[ -r "$l" ] || exit ${LOCK_UNUSABLE}`,
  'exec 9<"$l"',
  `flock -E ${LOCK_FAILED} -w ${LOCK_WAIT_SEC} 9 || exit`,
  `[ "$l" -ef /proc/self/fd/9 ] && export ${DEPLOY_LOCK_ENV}=1 && exec "$@"`,
  `done; exit ${LOCK_FAILED}`,
]
  .join("; ")
  .replace("do; ", "do ")

// 명령 앞에 붙일 잠금. 순서를 늘 공통 잠금, 설정 잠금으로 두어 서로 기다리지 않게 한다
export const lockPrefix = (lock: Lock): string =>
  `flock -E ${COMMON_LOCK_FAILED} -w ${LOCK_WAIT_SEC} ${shPath(COMMON_LOCK)}${lock.path ? ` sh -c ${shq(WITH_DEPLOY_LOCK)} mc ${shPath(lock.path)}` : ""}`

export const lockFailure = (code: number, lock: Lock): string | null =>
  code === COMMON_LOCK_FAILED
    ? `이 서버에서 다른 정리가 돌고 있어 ${LOCK_WAIT_SEC}초 안에 잠금을 얻지 못했다`
    : code === LOCK_FAILED
      ? `설정의 잠금을 ${LOCK_WAIT_SEC}초 안에 얻지 못했다(${lock.path})`
      : code === LOCK_UNUSABLE && lock.path
        ? `설정의 잠금 파일이 있는지 확인하지 못했거나 읽을 권한이 없다(${lock.path})`
        : null

export class SessionError extends Error {
  readonly code: number
  constructor(code: number, message: string) {
    super(message)
    this.code = code
  }
}

export type RunOpts = { timeoutSec?: number }

type Waiting = { mark: string; command: string; timeoutSec: number; resolve: (r: RunResult) => void }

const failed = (failure: "timeout" | "oserror", message: string): RunResult => ({ code: failure === "timeout" ? -9 : 127, stdout: "", stderr: "", failure, message })

export class Session {
  private readonly pipe: Pipe
  private readonly token = randomBytes(8).toString("hex")
  private seq = 0
  private queue: Waiting[] = []
  private out = Buffer.alloc(0)
  private err = Buffer.alloc(0)
  private timer: NodeJS.Timeout | null = null
  private closed: string | null = null
  private closing = false
  private readonly exited: Promise<number>

  constructor(pipe: Pipe) {
    this.pipe = pipe
    pipe.onStdout((b) => {
      this.out = Buffer.concat([this.out, b])
      this.settle()
    })
    pipe.onStderr((b) => {
      this.err = Buffer.concat([this.err, b])
      this.settle()
    })
    this.exited = new Promise((done) =>
      pipe.onExit((code, error) => {
        this.fail(error ? error.message : `연결이 끊겼다(종료 코드 ${code ?? "없음"})`)
        done(code ?? SSH_FAILED)
      }),
    )
  }

  // 명령 하나를 돌린다. 실패해도 던지지 않는다. 연결이 끊겼거나 시간이 넘으면 failure 가 있고, 그 뒤 명령은 모두 돌지 않는다
  run(argv: string[], opts: RunOpts = {}): Promise<RunResult> {
    if (this.closed !== null) return Promise.resolve(failed("oserror", this.closed))
    return new Promise((resolve) => {
      const mark = `mc-${this.token}-${++this.seq}`
      this.queue.push({ mark, command: argv[0], timeoutSec: opts.timeoutSec ?? 60, resolve })
      this.pipe.write(`${argv.map(shq).join(" ")} </dev/null; printf '\\n%s %d\\n' ${mark} "$?"; printf '\\n%s\\n' ${mark} >&2\n`)
      if (this.queue.length === 1) this.arm()
    })
  }

  // 종료 코드가 0 일 때만 표준 출력을 준다
  async text(argv: string[], opts: RunOpts = {}): Promise<string | null> {
    const r = await this.run(argv, opts)
    return r.failure || r.code !== 0 ? null : r.stdout
  }

  // 남은 명령이 끝나기를 기다렸다가 닫는다
  async close(): Promise<void> {
    if (this.closed === null && !this.closing) {
      this.closing = true
      this.pipe.end()
    }
    await this.exited
  }

  // 셸이 끝날 때까지 기다린 종료 코드. 여는 데 실패한 이유를 구분할 때 쓴다
  exitCode(): Promise<number> {
    return this.exited
  }

  private arm(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    const head = this.queue[0]
    if (!head) return
    this.timer = setTimeout(() => {
      const late = this.queue.shift()
      late?.resolve(failed("timeout", `${late.command} 가 ${late.timeoutSec}초 안에 끝나지 않았다`))
      this.fail("앞 명령이 제한 시간을 넘어 연결을 닫았다")
      this.pipe.kill()
    }, head.timeoutSec * 1000)
  }

  private fail(why: string): void {
    if (this.closed === null) this.closed = why
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    for (const w of this.queue.splice(0)) w.resolve(failed("oserror", this.closed))
  }

  private settle(): void {
    for (let head = this.queue[0]; head; head = this.queue[0]) {
      const outMark = Buffer.from(`\n${head.mark} `)
      const errMark = Buffer.from(`\n${head.mark}\n`)
      const o = this.out.indexOf(outMark)
      const e = this.err.indexOf(errMark)
      const end = o < 0 ? -1 : this.out.indexOf(10, o + outMark.length)
      if (o < 0 || e < 0 || end < 0) return
      const text = (b: Buffer) => b.toString("utf8").replace(/\r\n/g, "\n")
      const result: RunResult = {
        code: Number(this.out.subarray(o + outMark.length, end).toString()),
        stdout: text(this.out.subarray(0, o)),
        stderr: text(this.err.subarray(0, e)),
        failure: null,
        message: "",
      }
      this.out = this.out.subarray(end + 1)
      this.err = this.err.subarray(e + errMark.length)
      this.queue.shift()
      this.arm()
      head.resolve(result)
    }
  }
}

// 셸 연결을 연다. 접속이나 잠금에 실패하면 SessionError 를 던진다
export async function openSession(where: Where, opts: { lock?: Lock } = {}): Promise<Session> {
  const shell = opts.lock ? `${lockPrefix(opts.lock)} timeout -k 10 ${LOCKED_SHELL_SEC} sh` : "exec sh"
  const pipe = where.host === null ? openPipe("sh", ["-c", shell]) : openPipe("ssh", [...SSH_OPTIONS, where.host, `sh -c ${shq(shell)}`])
  const session = new Session(pipe)
  // 첫 명령이 돌아오면 접속과 잠금이 끝난 것이다. 접속할 때 나온 안내 문구도 이 답에 섞여 지나간다
  const hello = await session.run(["export", "LC_ALL=C"], { timeoutSec: (opts.lock ? LOCK_WAIT_SEC * 2 : 0) + 45 })
  if (!hello.failure && hello.code === 0) return session
  const code = hello.failure === "timeout" ? SSH_FAILED : await session.exitCode()
  const why = opts.lock ? lockFailure(code, opts.lock) : null
  if (why) throw new SessionError(code, why)
  if (opts.lock && code !== SSH_FAILED) throw new SessionError(LOCK_UNUSABLE, `flock 으로 잠그지 못했다(종료 코드 ${code}). util-linux 의 flock 과 timeout 명령이 있는지, 잠금 경로가 맞는지 확인한다`)
  throw new SessionError(SSH_FAILED, where.host === null ? `셸을 열지 못했다(${hello.message})` : `접속하지 못했다(ssh ${where.host}). 접속 이름, 호스트 키, 서버 전원과 네트워크를 확인한다`)
}
