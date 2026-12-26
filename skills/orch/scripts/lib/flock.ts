// 파일 하나에 flock 을 잡은 채로 함수를 부른다. 무거운 검사 대기열(slot/heavy-slot.ts)과 맥 상태(lib/machine/machine-capacity.ts)가 함께 쓴다.
//
// Node 에는 flock 이 없어 perl 자식이 잠금을 쥐고 "locked" 를 낸 뒤 stdin 이 닫힐 때까지 기다린다.
// 옛 heavy-slot.py 가 같은 파일에 fcntl.flock 을 걸었으므로, 옮기는 동안 옛 버전과 같은 slot 폴더를 써도 서로를 막는다.
// 이 프로세스가 죽으면 stdin 이 닫혀 도우미도 끝나고 잠금이 풀린다. 도우미는 따로 그룹으로 띄워
// 터미널의 Ctrl-C 가 잠금을 쥔 도중에 도우미만 죽이지 않게 한다.
//
// fn 은 되도록 동기로 쓴다. 도중에 다른 이벤트가 끼어들지 않게 하려는 것이다. Promise 를 돌려주면 끝날 때까지 잠금을 쥔다.
// 잠금을 겹쳐 잡는 클라우드 시작(lib/cloud/dispatch.ts)만 그렇게 쓴다.
// stop 을 주면 기다리는 중에 멈출 수 있다. stop.stopped() 가 참이 아닐 때만 깨울 함수를 등록하고, 깨우면 도우미를 끝내고
// stop.error() 를 던진다. 이미 멈춘 뒤에 부른 잠금(반납)은 끝까지 기다린다.
//
// 테스트는 withLocker 로 잠금 함수를 바꿔 끼운다. 주입은 이 호출에서 시작한 비동기 흐름에만 적용한다.
// 잠금 다툼은 운영체제가 맡으므로, 바꿔 끼운 잠금은 perl 없이 fn 을 부르는 판단만 남긴다.

import { AsyncLocalStorage } from "node:async_hooks"
import { spawn } from "node:child_process"
import { basename } from "node:path"

export const LOCK_HELPER = [
  "use Fcntl qw(:flock);",
  'open(my $f, ">>", $ARGV[0]) or die "$ARGV[0]: $!\\n";',
  'flock($f, LOCK_EX) or die "flock $ARGV[0]: $!\\n";',
  '$| = 1; print "locked\\n";',
  "my $rest = <STDIN>;",
].join(" ")

export type LockStop = {
  stopped: () => boolean
  add: (wake: () => void) => void
  remove: (wake: () => void) => void
  error: () => Error
}

export type Locker = <T>(lockFile: string, fn: () => T, stop?: LockStop) => Promise<T>

const lockers = new AsyncLocalStorage<Locker>()

export function withLocker<T>(locker: Locker, action: () => T): T {
  return lockers.run(locker, action)
}

// start 는 잠금을 쥘 도우미를 띄운다. 이 함수의 테스트만 가짜 자식을 준다
export async function locked<T>(lockFile: string, fn: () => T, stop?: LockStop, start: typeof spawn = spawn): Promise<T> {
  const locker = lockers.getStore()
  if (locker) return locker(lockFile, fn, stop)
  const name = basename(lockFile)
  const helper = start("perl", ["-e", LOCK_HELPER, lockFile], { stdio: ["pipe", "pipe", "pipe"], detached: true })
  const closed = new Promise<void>((resolve) => helper.once("close", () => resolve()))
  let acquired = false
  let wake: (() => void) | undefined
  try {
    await new Promise<void>((resolve, reject) => {
      helper.once("error", (e: Error) => reject(new Error(`${name} 을 잡을 perl 을 띄우지 못했다: ${e.message}`)))
      // 파일을 더 열 수 없으면(EMFILE) spawn 은 던지지 않고 pid 와 파이프가 없는 자식을 돌려준 뒤 error 를 낸다.
      // 띄우지 못했으면 파이프를 건드리지 않고 위의 거절만 기다린다. fn 은 부르지 않는다
      if (helper.pid === undefined) return
      helper.stdin.on("error", () => {})
      let out = ""
      let err = ""
      if (stop && !stop.stopped()) {
        wake = () => {
          if (acquired) return
          reject(stop.error())
          helper.kill("SIGTERM")
        }
        stop.add(wake)
      }
      helper.stdout.on("data", (chunk: Buffer) => {
        out += chunk.toString("utf8")
        if (out.includes("locked\n")) {
          acquired = true
          resolve()
        }
      })
      helper.stderr.on("data", (chunk: Buffer) => {
        err += chunk.toString("utf8")
      })
      helper.once("exit", (code) => reject(new Error(`${name} 을 잡지 못했다(perl 종료 코드 ${code}): ${err.trim()}`)))
    })
    return await fn()
  } finally {
    if (wake && stop) stop.remove(wake)
    if (helper.pid !== undefined) {
      helper.stdin.end()
      await closed
    }
  }
}
