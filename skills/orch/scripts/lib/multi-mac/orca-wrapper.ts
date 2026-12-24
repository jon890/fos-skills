// 두 맥 경계의 orca 래퍼 본체다. 같은 폴더의 확장자 없는 shim(orca)이 main 을 부른다.
//
// 하위 스크립트가 평소처럼 `orca` 를 불러도 PreToolUse 훅과 같은 판정(lib/distribution/multi-mac-policy.ts)을 거치게 한다.
// lib/orca.ts 를 불러온 orch 프로세스가 run, runAsync 로 부르는 orca 는 orca-direct.ts 가 같은 판정(route)을 자기 프로세스에서 하고 이 래퍼를 띄우지 않는다.
// 셸이 이미 펼친 인자를 받으므로 변수와 명령 치환은 보지 않는다. ORCA_ENVIRONMENT 는 이 프로세스의 환경에서 읽는다.
//
// 에이전트 판별: CLAUDECODE=1 이면 claude 다. 그 밖(Codex, 사용자 셸, 판별 못 함)은 교차 맥 호출을 막는다.
// 교차 맥이 아닌 호출은 정책 파일을 읽지 않고 바로 진짜 orca 로 넘긴다.
//
// 저장소 판정: 세션 시작 훅이 적은 ORCH_SESSION_CWD(세션의 작업 디렉터리)와 지금 디렉터리를 모두 판정해 둘 다 통과해야 넘긴다.
// 허용하지 않은 저장소의 세션에서 하위 스크립트가 허용 저장소로 cd 해 보내는 일을 막는다.
// ORCH_SESSION_CWD 의 폴더가 지워졌으면(머지된 워크트리의 정리 등) 이 세션을 띄운 폴더(ORCH_SESSION_ROOT)를 대신 판정한다.
// 허용 범위가 넓어지지 않게, 훅이 폴더가 있을 때 적은 저장소(ORCH_SESSION_CWD_REPO)가 띄운 폴더의 저장소와 같을 때만 그렇게 한다.
// 허용한 저장소 안에 다른 저장소의 폴더를 둘 수 있어 지워진 경로를 품은 저장소로는 판정하지 않는다. 적은 값이 없으면 막는다.
//
// 진짜 orca: PATH 를 앞에서부터 보며 실행할 수 있는 `orca` 파일(폴더는 넘어간다) 가운데 실경로의 폴더가 skills/orch/scripts/lib/multi-mac 나
// skills/orch/scripts/lib/guard 로 끝나지 않는 첫 파일이다. 플러그인 버전이 다른 래퍼나 핸들러 가드를 진짜로 보면
// 서로를 끝없이 부른다.
//
// 종료 코드: 거부하면 stderr 에 이유를 내고 126. 진짜 orca 를 찾지 못하면 127. 통과면 진짜 orca 의 종료 코드,
// 시그널로 죽으면 128 + 신호 번호다.

import { spawnSync } from "node:child_process"
import { accessSync, constants, realpathSync, statSync } from "node:fs"
import { delimiter, dirname, join, resolve } from "node:path"
import { isFile } from "../fs.ts"
import { inboxSender, judgeOrca, orcaCall } from "../distribution/multi-mac-policy.ts"
import { signalCode } from "../proc.ts"
import { repoIdOf } from "./session-repo.ts"

const GUARD_TAILS = [join("skills", "orch", "scripts", "lib", "multi-mac"), join("skills", "orch", "scripts", "lib", "guard")]
const isGuardDir = (dir: string) => GUARD_TAILS.some((tail) => dir.endsWith(tail))

function realOr(p: string): string {
  try {
    return realpathSync(p)
  } catch {
    return resolve(p)
  }
}

// PATH 의 폴더 dir 에 있는 orca 가 이 래퍼(다른 버전 포함)인가
export function isWrapperDir(dir: string): boolean {
  return [dirname(realOr(join(dir, "orca"))), realOr(dir)].some((found) => found.endsWith(GUARD_TAILS[0]))
}

export function agentOf(env: NodeJS.ProcessEnv): string | null {
  return env.CLAUDECODE === "1" ? "claude" : null
}

export function realOrca(pathValue = process.env.PATH ?? ""): string | null {
  for (const dir of pathValue.split(delimiter)) {
    if (!dir) continue
    const candidate = join(dir, "orca")
    // 폴더도 X_OK 를 통과한다
    if (!isFile(candidate)) continue
    try {
      accessSync(candidate, constants.X_OK)
    } catch {
      continue
    }
    if (isGuardDir(dirname(realOr(candidate))) || isGuardDir(realOr(dir))) continue
    return candidate
  }
  return null
}

const isDir = (dir: string) => statSync(dir, { throwIfNoEntry: false })?.isDirectory() === true

// 이 세션을 띄운 폴더. 부모 세션에서 물려받은 값이면(id 가 다르면) 쓰지 않는다(lib/board/board-window.ts 와 같은 판정)
function sessionRoot(env: NodeJS.ProcessEnv): string | null {
  const own = !!env.ORCH_SESSION_ROOT_ID && env.ORCH_SESSION_ROOT_ID === env.CLAUDE_CODE_SESSION_ID
  return own && env.ORCH_SESSION_ROOT && isDir(env.ORCH_SESSION_ROOT) ? env.ORCH_SESSION_ROOT : null
}

// 세션 쪽에서 판정할 폴더와, 기준 폴더가 지워져 다른 폴더로 확인할 때 거부 문구에 붙일 설명
function sessionDirs(env: NodeJS.ProcessEnv): { dirs: string[]; note: string } {
  const base = env.ORCH_SESSION_CWD
  if (!base) return { dirs: [], note: "" }
  const root = isDir(base) ? null : sessionRoot(env)
  if (!root || !env.ORCH_SESSION_CWD_REPO || env.ORCH_SESSION_CWD_REPO !== repoIdOf(root)) return { dirs: [base], note: "" }
  return { dirs: [root], note: ` (세션 작업 디렉터리 ${base} 가 없어 ${root} 로 확인했다)` }
}

// reply 판정이 받은편지함을 읽을 orca. ORCA 로 지정했으면 그 값이고, 아니면 그 조회도 판정해 나온 진짜 orca 다
function inboxOrca(env: NodeJS.ProcessEnv, cwd: string): string {
  if (env.ORCA) return env.ORCA
  const routed = route(["orchestration", "inbox"], env, cwd)
  return "bin" in routed ? routed.bin : "orca"
}

// 래퍼가 할 일을 정한다. 거부와 진짜 orca 를 찾지 못한 경우는 종료 코드와 stderr 줄, 통과면 넘길 진짜 orca 경로다.
// 프로세스를 띄우지 않으므로 테스트는 이 함수로 판정과 진짜 orca 찾기를 본다
export type Route = { code: number; message: string } | { bin: string }

export function route(argv: string[], env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): Route {
  const words = argv.map((text) => ({ text, dynamic: false }))
  const envValue = env.ORCA_ENVIRONMENT
  const call = orcaCall(words, envValue === undefined ? {} : { ORCA_ENVIRONMENT: { text: envValue, dynamic: false } })
  let verdict: { allow: true } | { allow: false; reason: string } = { allow: true }
  try {
    const session = sessionDirs(env)
    for (const dir of new Set([...session.dirs, cwd])) {
      verdict = judgeOrca(call, { cwd: dir, agent: agentOf(env), sender: (id) => inboxSender(id, inboxOrca(env, cwd), cwd) })
      if (verdict.allow) continue
      verdict = { allow: false, reason: `${verdict.reason}${session.note}` }
      break
    }
  } catch (err) {
    verdict = { allow: false as const, reason: `orch 두 맥 경계: 판정하다 예상 밖 오류가 났다: ${err instanceof Error ? err.message : String(err)}` }
  }
  if (!verdict.allow) return { code: 126, message: verdict.reason }
  const bin = realOrca(env.PATH ?? "")
  return bin ? { bin } : { code: 127, message: "orch 두 맥 경계: PATH 에서 래퍼가 아닌 진짜 orca 를 찾지 못했다" }
}

export function launchError(bin: string, err: Error): string {
  return `orch 두 맥 경계: ${bin} 를 실행하지 못했다: ${err.message}`
}

export function main(argv: string[]): number {
  const routed = route(argv)
  if ("code" in routed) {
    process.stderr.write(`${routed.message}\n`)
    return routed.code
  }
  const { bin } = routed
  const done = spawnSync(bin, argv, { stdio: "inherit" })
  if (done.error) {
    process.stderr.write(`${launchError(bin, done.error)}\n`)
    return 127
  }
  if (done.signal) return signalCode(done.signal)
  return done.status ?? 1
}
