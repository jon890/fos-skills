// 저장소 스크립트가 자식 프로세스를 띄우는 자리. child_process.spawnSync 와 같다.
// 테스트는 useSpawn 으로 가짜 실행을 끼워 프로세스 없이 명령의 main 을 부른다. 끼우지 않으면 실제 프로세스를 띄운다.

import * as childProcess from 'node:child_process'

let fake: typeof childProcess.spawnSync | undefined

// 끼울 실행을 정하고 앞의 것을 돌려준다. 다 쓰면 돌려받은 것으로 되돌린다. undefined 는 실제 프로세스다
export function useSpawn(next: typeof childProcess.spawnSync | undefined): typeof childProcess.spawnSync | undefined {
  const previous = fake
  fake = next
  return previous
}

export const spawnSync = ((...args: unknown[]) => Reflect.apply(fake ?? childProcess.spawnSync, undefined, args)) as typeof childProcess.spawnSync
