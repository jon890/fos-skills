// gh 호출 기록(state/gh/logs)의 caller 칸에 적을 「부른 단계」 이름을 정한다.
// 같은 프로세스 안에서는 withGhCaller 가 정한 이름(상주 루프의 단계 `loop prs` 등)이 앞선다.
// 자식 프로세스는 ORCH_GH_CALLER 환경 변수로 받는다. bin/orch.ts 가 명령 이름(`queue merge`, `queue reserve`, `queue gate`)을 넣고,
// withGhCaller 도 동작하는 동안 이 값을 바꿔 그 사이 띄운 자식이 같은 이름을 물려받는다.
// 둘 다 없으면 실행한 스크립트 파일 이름(확장자 제외)이다.
// withGhCaller 는 환경 변수를 잠시 바꾸므로 같은 프로세스에서 동시에 도는 단계끼리는 자식에게 넘기는 이름이 섞일 수 있다. 상주 루프의 단계는 차례로 돈다.

import { AsyncLocalStorage } from "node:async_hooks"
import { basename, extname } from "node:path"

export const GH_CALLER_ENV = "ORCH_GH_CALLER"
const store = new AsyncLocalStorage<string>()

// 이름을 고르는 순수 함수. 안쪽 이름, 환경 변수, 스크립트 이름 차례다. 모두 없으면 unknown 이다
export function callerName(inner: string | undefined, env: string | undefined, script: string | undefined): string {
  if (inner) return inner
  if (env) return env
  if (script) return basename(script, extname(script)) || "unknown"
  return "unknown"
}

export function ghCaller(): string {
  return callerName(store.getStore(), process.env[GH_CALLER_ENV], process.argv[1])
}

export function withGhCaller<T>(name: string, action: () => T): T {
  const previous = process.env[GH_CALLER_ENV]
  const restore = () => {
    if (previous === undefined) delete process.env[GH_CALLER_ENV]
    else process.env[GH_CALLER_ENV] = previous
  }
  process.env[GH_CALLER_ENV] = name
  let result: T
  try {
    result = store.run(name, action)
  } catch (error) {
    restore()
    throw error
  }
  if (result instanceof Promise) return result.finally(restore) as T
  restore()
  return result
}
