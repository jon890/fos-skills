// pr-review 명령이 함께 쓰는 출력과 자식 실행.
// 출력은 자식 프로세스와 같은 fd 에 쓰므로 순서가 바뀌지 않게 동기로 쓴다. 파이프가 가득 차 EAGAIN 이 나도 다 쓴다.
// 테스트는 useIo 로 출력과 자식 실행을 바꿔 끼워 프로세스 없이 main 을 부른다. 바꾸지 않으면 실제 fd 와 실제 프로세스를 쓴다.

import * as childProcess from "node:child_process"
import { writeSync } from "node:fs"

export type Io = {
  write?: (fd: 1 | 2, text: string) => void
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
  let buf = Buffer.from(text)
  while (buf.length) {
    try {
      buf = buf.subarray(writeSync(fd, buf))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EAGAIN") throw error
    }
  }
}
