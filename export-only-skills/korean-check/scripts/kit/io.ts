// 명령이 함께 쓰는 출력, 표준 입력, 자식 실행.
// 출력은 자식 프로세스와 같은 fd 에 쓰므로 순서가 바뀌지 않게 동기로 쓴다.
// 테스트는 useIo 로 출력, 표준 입력, 자식 실행을 바꿔 끼워 프로세스 없이 main 을 부른다. 바꾸지 않으면 실제 fd 와 실제 프로세스를 쓴다.
// 바꿔 끼우는 방법을 따로 가진 스킬은 useIo 대신 writeFd 와 returncode 만 가져다 쓴다.

import * as childProcess from "node:child_process"
import { readSync, writeSync } from "node:fs"
import { constants } from "node:os"

export type Io = {
  write?: (fd: 1 | 2, text: string) => void
  stdin?: () => Buffer
  spawnSync?: typeof childProcess.spawnSync
}

let io: Io = {}

// 바꿔 끼울 것을 정하고 앞의 것을 돌려준다. 다 쓰면 돌려받은 것으로 되돌린다
export function useIo(next: Io): Io {
  const previous = io
  io = next
  return previous
}

// child_process.spawnSync 와 같다. 테스트가 끼운 실행이 있으면 그것을 부른다
export const spawnSync = ((...args: unknown[]) => Reflect.apply(io.spawnSync ?? childProcess.spawnSync, undefined, args)) as typeof childProcess.spawnSync

export function write(fd: 1 | 2, text: string): void {
  if (io.write) return io.write(fd, text)
  writeFd(fd, text)
}

// 실제 fd 에 끝까지 쓴다
export function writeFd(fd: 1 | 2, text: string): void {
  let buf = Buffer.from(text)
  while (buf.length) {
    try {
      buf = buf.subarray(writeSync(fd, buf))
    } catch (error) {
      // 파이프가 가득 찼다. 비워질 때까지 다시 쓴다
      if ((error as NodeJS.ErrnoException).code !== "EAGAIN") throw error
    }
  }
}

// 표준 입력 전체. 글자로 푸는 방법(UTF-8 이 아닐 때 던질지)은 부르는 쪽이 정한다
export function readStdinBytes(): Buffer {
  if (io.stdin) return io.stdin()
  const chunks: Buffer[] = []
  const buf = Buffer.alloc(1 << 16)
  for (;;) {
    let n: number
    try {
      n = readSync(0, buf, 0, buf.length, null)
    } catch (error) {
      // 비동기 파이프가 아직 비었다. 다시 읽는다
      if ((error as NodeJS.ErrnoException).code === "EAGAIN") continue
      if ((error as NodeJS.ErrnoException).code === "EOF") break
      throw error
    }
    if (n === 0) break
    chunks.push(Buffer.from(buf.subarray(0, n)))
  }
  return Buffer.concat(chunks)
}

// Popen.returncode. 신호로 끝나면 신호 번호의 음수다
export function returncode(done: { status: number | null; signal: NodeJS.Signals | null }): number {
  if (done.status !== null) return done.status
  return done.signal ? -(constants.signals[done.signal] ?? 1) : 1
}
