// 이 폴더의 명령이 함께 쓰는 출력, 자식 프로세스 실행, 진입 판정. 자식 프로세스와 같은 fd 에 쓰는 일이 없어도 순서가 바뀌지 않게 동기로 쓴다.
// 테스트는 useIo 로 출력과 자식 실행을 바꿔 끼워 프로세스 없이 main 을 부른다. 바꾸지 않으면 실제 fd 와 실제 프로세스를 쓴다.

import * as childProcess from 'node:child_process'
import { realpathSync, writeSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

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
  let buf = Buffer.from(text)
  while (buf.length) {
    try {
      buf = buf.subarray(writeSync(fd, buf))
    } catch (error) {
      // 파이프가 가득 찼다. 비워질 때까지 다시 쓴다
      if ((error as NodeJS.ErrnoException).code !== 'EAGAIN') throw error
    }
  }
}

// import.meta.main 은 Node 24.2 부터 있다. 24.0·24.1 에서 아무것도 하지 않고 0 으로 끝나지 않게 경로로도 본다.
// 심볼릭 링크로 불리면 argv[1] 은 링크 경로이고 import.meta.url 은 실체 경로라 둘 다 실체로 바꿔 비교한다
export function isMain(url: string, flag: boolean | undefined): boolean {
  if (flag) return true
  if (process.argv[1] === undefined) return false
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(url))
  } catch {
    return false
  }
}
