// orch 코드가 이름 `orca` 로 부르는 명령을 래퍼 프로세스 없이 띄운다. lib/orca.ts 가 불러와 proc.ts 의 run, runAsync 에 등록한다.
//
// PATH 에서 처음 찾는 orca 가 두 맥 경계의 래퍼(이 폴더의 orca)면, 래퍼가 하던 판정(orca-wrapper.ts 의 route)을 이 프로세스에서 한다.
// 거부와 진짜 orca 없음은 래퍼와 같은 종료 코드(126, 127)와 stderr 로 끝내고, 통과면 진짜 orca 를 바로 띄운다.
// 판정 규칙은 부른 orch 코드의 번들 것이다. 명령 종류로 판정을 건너뛰지 않는다.
//
// 래퍼는 자식 프로세스로서 판정하므로, 자식에게 넘길 작업 폴더와 환경 변수로 판정한다. 판정 코드 안쪽은 process.env 를 읽어서
// 판정하는 동안만 이 프로세스의 환경을 그 값으로 바꾼다. route 는 동기 함수라 그 사이에 다른 코드가 돌지 않는다.
//
// 아래는 손대지 않고(null) 지금까지처럼 이름이나 경로 그대로 띄운다.
//   ORCA 로 실행 파일을 지정했다. 이벤트 핸들러의 ORCA 는 가드(lib/guard/orca)의 경로라 여기 든다
//   PATH 에서 처음 찾는 orca 가 래퍼가 아니다. 핸들러의 PATH 맨 앞은 가드 폴더라 여기 든다
//   작업 폴더가 없거나, 다른 작업 폴더로 띄우는데 판정이 읽는 경로가 상대 경로다. 이 프로세스에서는 다른 파일을 가리킨다

import { accessSync, constants, realpathSync } from "node:fs"
import { delimiter, isAbsolute, join } from "node:path"
import { isFile } from "../fs.ts"
import { childEnv, routeLaunches } from "../proc.ts"
import type { Routed, RunOptions } from "../proc.ts"
import { isWrapperDir, launchError, route } from "./orca-wrapper.ts"

// 판정이 파일 경로로 읽는 환경 변수
const PATH_KEYS = ["ORCH_DIR", "ORCH_MACHINE_DIR", "ORCH_MULTI_MAC_POLICY", "ORCH_PRIVATE_WORDS", "ORCH_SESSION_CWD", "ORCH_SESSION_ROOT"]

// PATH 에서 처음 찾는 orca 가 래퍼인가. 빈 칸(작업 폴더)이 앞에 있으면 무엇을 찾을지 모르므로 아니라고 본다
function wrapperFirst(pathValue: string): boolean {
  for (const dir of pathValue.split(delimiter)) {
    if (!dir) return false
    const candidate = join(dir, "orca")
    if (!isFile(candidate)) continue
    try {
      accessSync(candidate, constants.X_OK)
    } catch {
      continue
    }
    return isWrapperDir(dir)
  }
  return false
}

function hasRelative(env: NodeJS.ProcessEnv): boolean {
  return [...PATH_KEYS.map((key) => env[key]), ...(env.PATH ?? "").split(delimiter)].some((value) => !!value && !isAbsolute(value))
}

function withProcessEnv<T>(env: NodeJS.ProcessEnv, action: () => T): T {
  const changed = [...new Set([...Object.keys(process.env), ...Object.keys(env)])].filter((key) => process.env[key] !== env[key])
  const saved = changed.map((key) => [key, process.env[key]] as const)
  const put = (key: string, value: string | undefined) => {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  try {
    for (const key of changed) put(key, env[key])
    return action()
  } finally {
    for (const [key, value] of saved) put(key, value)
  }
}

export function directOrca(argv: string[], opts: RunOptions): Routed | null {
  if (argv[0] !== "orca") return null
  const env = childEnv(opts.env) ?? process.env
  if (!wrapperFirst(env.PATH ?? "")) return null
  let cwd: string
  try {
    cwd = realpathSync(opts.cwd ?? process.cwd())
    if (cwd !== realpathSync(process.cwd()) && hasRelative(env)) return null
  } catch {
    return null
  }
  const routed = withProcessEnv(env, () => route(argv.slice(1), process.env, cwd))
  if ("code" in routed) return { done: { code: routed.code, stdout: "", stderr: `${routed.message}\n`, timedOut: false } }
  const { bin } = routed
  return { bin, failure: (err) => ({ code: 127, stdout: "", stderr: `${launchError(bin, err)}\n`, timedOut: false }) }
}

routeLaunches(directOrca)
