// 백엔드 목록과 선택 규칙.

import { configPath, configTarget, configValue } from "../config.ts"
import { UsageError } from "../errors.ts"
import { eprint } from "../io.ts"
import { pyStrOf } from "../pylike.ts"
import { AgentBrowserBackend } from "./agent_browser.ts"
import type { Backend } from "./base.ts"
import { CmuxBackend } from "./cmux.ts"
import { EgoBackend } from "./ego.ts"
import { OrcaBackend } from "./orca.ts"
import { runtimeEnv } from "../runtime.ts"

export const BACKENDS = new Map<string, Backend>([new EgoBackend(), new OrcaBackend(), new AgentBrowserBackend(), new CmuxBackend()].map((b) => [b.name, b]))

// 자동 감지 순서. 로그인 세션이 필요한 주소는 ego 가 먼저다. ego 는 사용자가
// 로그인해 둔 프로필의 세션을 그대로 쓰고, orca 의 탭은 그 세션을 갖지 않는다.
// cmux 는 마지막이다. 설치돼 있어도 cmux 밖에서는 소켓 접근이 거부되므로 (실측)
// 자동 감지로 먼저 잡히면 쓸 수 없는 백엔드가 선택된다.
const DETECT_ORDER = ["ego", "orca", "agent-browser", "cmux"]

export const EGO_INSTALL_URL = "https://lite.ego.app/"

// 관리를 멈춘 백엔드. 코드는 남겨 두고 동작도 그대로지만 쓰지 말라고 알린다.
export const DEPRECATED_BACKENDS = new Set(["agent-browser"])
export const DEPRECATED_MARK = "더 이상 관리하지 않음"

// 환경변수 → 설정 파일 → 자동 감지 순서로 백엔드를 정한다. 이름은 설정 파일에서 읽은 값이라 문자열이 아닐 수 있다
export function resolveBackendName(): [unknown, string] {
  const fromEnv = runtimeEnv().BROWSER_DRIVER
  if (fromEnv) return [fromEnv, "환경변수 BROWSER_DRIVER"]
  const fromConfig = configValue("driver")
  if (fromConfig) return [fromConfig, `${configPath()} 의 driver`]
  for (const name of DETECT_ORDER) {
    if (BACKENDS.get(name)!.available()) return [name, "자동 감지"]
  }
  throw new UsageError(
    `쓸 수 있는 브라우저 백엔드가 없다. ego lite(${EGO_INSTALL_URL})를 먼저 설치한다.\n` + "orca 를 설치해도 된다.\n" + `${configTarget()} 에 driver 를 적을 수도 있다. 자세한 상태는 doctor 로 본다.`,
  )
}

// 이름이 백엔드 목록에 있는지. 문자열이 아니면 없는 이름이다
export function backendByName(name: unknown): Backend | undefined {
  return typeof name === "string" ? BACKENDS.get(name) : undefined
}

export function unknownBackendMessage(name: unknown, source: string): string {
  return `모르는 백엔드: ${pyStrOf(name)} (${source}). 쓸 수 있는 값: ${[...BACKENDS.keys()].join(", ")}`
}

// 정한 이름의 백엔드를 낸다. 모르는 이름이거나 설치돼 있지 않으면 던진다. doctor 도 이것으로 판정한다
export function usableBackend(name: unknown, source: string): Backend {
  const backend = backendByName(name)
  if (!backend) throw new UsageError(unknownBackendMessage(name, source))
  if (!backend.available()) throw new UsageError(`${backend.name} 을 찾지 못했다 (${source}). 설치했는지 doctor 로 본다.`)
  return backend
}

export function loadBackend(): Backend {
  const [name, source] = resolveBackendName()
  const backend = usableBackend(name, source)
  if (DEPRECATED_BACKENDS.has(backend.name)) {
    eprint(`경고: ${backend.name} 백엔드는 ${DEPRECATED_MARK}. ego lite(${EGO_INSTALL_URL})로 옮기길 권한다.`)
  }
  return backend
}
