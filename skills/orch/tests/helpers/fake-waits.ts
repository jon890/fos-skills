// 제품 코드가 동기로 쉬는 자리(Atomics.wait)를 실제로 쉬지 않게 바꾼다. 재시도 간격이나 잠금 기한을 테스트가 그대로 기다리지 않게 하려는 것이다.
// 시계(Date.now)는 부른 순간에 멈추고 쉬겠다고 한 만큼만 앞으로 간다. 그래서 기한이 있는 기다림도 컴퓨터 부하와 관계없이 같은 횟수를 돈다.
// 돌려주는 배열에 쉰 간격(ms)이 차례로 쌓인다. 테스트는 이 배열로 쉬는 횟수와 간격을 확인한다. 테스트가 끝나면 되돌린다.
// 다른 스레드를 기다리는 Atomics.wait 도 바로 돌아오므로 worker thread 를 쓰는 테스트에는 쓰지 않는다.

import { syncBuiltinESMExports } from "node:module"
import type { TestContext } from "node:test"
import timers from "node:timers/promises"

export function fakeWaits(t: TestContext): number[] {
  const waits: number[] = []
  let now = Date.now()
  t.mock.method(Date, "now", () => now)
  t.mock.method(Atomics, "wait", (_array: Int32Array, _index: number, _value: number, ms: number) => {
    waits.push(ms)
    now += ms
    return "timed-out"
  })
  return waits
}

// node:timers/promises 의 setTimeout 을 바로 돌아오게 바꾸고 시계(Date.now)를 now 로 바꾼다. 쉬겠다고 한 간격(ms)은 onSleep 이 받는다. signal 옵션은 지원하지 않는다.
// 돌려주는 함수가 되돌린다. 전역을 바꾸므로, 테스트가 동시에 도는 파일에서는 inProcess 로 하나씩 도는 호출 안에서만 바꾼다.
// 쉬는 동안 다른 비동기 작업이 끝나기를 기다리는 곳(동시에 잡는 잠금 등)에는 쓰지 않는다.
export function replaceSleeps(now: () => number, onSleep: (ms: number) => void): () => void {
  const realNow = Date.now
  const realSleep = timers.setTimeout
  Date.now = now
  timers.setTimeout = (async (ms: number, value?: unknown) => {
    onSleep(ms)
    await new Promise((resolve) => setImmediate(resolve))
    return value
  }) as typeof realSleep
  syncBuiltinESMExports()
  return () => {
    Date.now = realNow
    timers.setTimeout = realSleep
    syncBuiltinESMExports()
  }
}

// 폴링 간격과 유예를 실제로 기다리지 않는다. 시계는 fakeWaits 처럼 멈추고 쉬겠다고 한 만큼만 앞으로 간다. 돌려주는 배열에 쉰 간격이 쌓인다.
// 테스트가 끝나면 되돌린다. 테스트가 동시에 도는 파일에는 쓰지 않는다.
export function fakeSleeps(t: TestContext): number[] {
  const waits: number[] = []
  let now = Date.now()
  t.after(
    replaceSleeps(
      () => now,
      (ms) => {
        waits.push(ms)
        now += ms
      },
    ),
  )
  return waits
}
