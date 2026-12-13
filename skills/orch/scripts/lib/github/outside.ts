// 포트 밖에서 GitHub 를 직접 부르는 함수의 틀. 배포 조회와 base workflow 조회처럼 포트 메서드로 두지 않는 호출을 여기 모은다(설계의 "포트 밖 직접 호출").
// 테스트는 withOutside 로 대신할 함수를 준다. PR1 에는 옮길 함수가 없다. 그 호출부를 옮기는 PR(PR2, PR3)이 Outside 에 이름을 더한다.

import { AsyncLocalStorage } from 'node:async_hooks'

// 이름마다 함수 하나. 비어 있는 동안은 아무 이름도 없다
export type Outside = { [name: string]: (...args: never[]) => unknown }

const real: Outside = {}
const stubs = new AsyncLocalStorage<Partial<Outside>>()

export function withOutside<T>(stub: Partial<Outside>, action: () => T): T {
  return stubs.run(stub, action)
}

export function outside(): Outside {
  return { ...real, ...stubs.getStore() } as Outside
}
